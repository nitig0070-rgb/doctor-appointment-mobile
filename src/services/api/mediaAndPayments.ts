import * as WebBrowser from "expo-web-browser";
import * as DocumentPicker from "expo-document-picker";
import { File, FileMode, UploadType } from "expo-file-system";
import { Platform } from "react-native";
import type {
  PaymentSuccessData,
  RazorpayOptions,
} from "react-native-razorpay";
import {
  ApiClientError,
  generateIdempotencyKey,
} from "@/services/api/apiClient";
import type { MobilePortalApi } from "@/services/api/portalApi";
import type {
  AllowedReportMimeType,
  AppointmentPaymentsResponse,
  ConfirmReportUploadResponse,
  CreatePaymentOrderResponse,
  RecordPaymentFailureResponse,
  ReportDownloadUrlResponse,
  RequestReportUploadUrlResponse,
  VerifyPaymentResponse,
} from "@/types/api";

export const MAX_REPORT_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_REPORT_MIME_TYPES = new Set<AllowedReportMimeType>([
  "application/pdf",
  "image/jpeg",
  "image/png",
]);
const RAZORPAY_PAYMENT_ID_RE = /^pay_[A-Za-z0-9]+$/;

/**
 * Thrown when authenticated user/session changes or ends mid-checkout so callers
 * abort cleanly without marking payment FAILED or leaking state across users.
 */
export class PaymentSessionAbortedError extends Error {
  constructor(
    message = "Session ended or account changed during payment checkout; aborting verification."
  ) {
    super(message);
    this.name = "PaymentSessionAbortedError";
  }
}

// Per-Set in-flight ownership tokens prevent one failed/cancelled call from
// deleting a dedupe key currently owned by another in-flight verification.
const inFlightPaymentTokens = new WeakMap<Set<string>, Map<string, symbol>>();

function getInFlightTokenMap(processedKeys: Set<string>): Map<string, symbol> {
  let map = inFlightPaymentTokens.get(processedKeys);
  if (!map) {
    map = new Map<string, symbol>();
    inFlightPaymentTokens.set(processedKeys, map);
  }
  return map;
}

export interface SelectedUploadFile {
  fileName: string;
  contentType: string;
  sizeBytes: number;
  body?: Blob | Uint8Array | string;
  uri?: string;
  headerBytes?: Uint8Array;
  cleanup?: () => Promise<void> | void;
}

export class ReportSessionAbortedError extends Error {
  constructor() {
    super("Report upload stopped because the session or screen changed.");
    this.name = "ReportSessionAbortedError";
  }
}

export async function deleteTemporaryCacheUri(uri?: string): Promise<void> {
  if (!uri || !/^file:/i.test(uri)) return;
  try {
    const cached = new File(uri);
    if (cached.exists) cached.delete();
  } catch {
    // Cache cleanup is best-effort and must not mask upload/validation errors.
  }
}

export async function pickReportDocument(): Promise<SelectedUploadFile | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: ["application/pdf", "image/jpeg", "image/png"],
    multiple: false,
    copyToCacheDirectory: true,
  });
  if (result.canceled || !result.assets?.length) return null;
  const asset = result.assets[0];
  if (!asset?.uri?.trim()) {
    throw new ApiClientError({
      status: 400,
      code: "BAD_REQUEST",
      message: "The selected file could not be opened.",
    });
  }
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => {
    cleanupPromise ??= deleteTemporaryCacheUri(asset.uri);
    return cleanupPromise;
  };
  if (
    typeof asset.size === "number" &&
    (!Number.isFinite(asset.size) || asset.size <= 0 || asset.size > MAX_REPORT_SIZE_BYTES)
  ) {
    await cleanup();
    throw new ApiClientError({
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      message: "Report file size must be between 1 byte and 5 MB.",
    });
  }
  return {
    fileName: asset.name,
    contentType: asset.mimeType ?? "",
    sizeBytes: asset.size ?? 0,
    uri: asset.uri,
    cleanup,
  };
}

export function formatFileSizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function expectedMimeFromExtension(fileName: string): AllowedReportMimeType {
  const trimmed = fileName.trim().toLowerCase();
  const dotIndex = trimmed.lastIndexOf(".");
  const extension = dotIndex >= 0 ? trimmed.slice(dotIndex + 1) : "";
  if (extension === "pdf") return "application/pdf";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "png") return "image/png";
  throw new ApiClientError({
    status: 415,
    code: "UNSUPPORTED_MEDIA_TYPE",
    message: "Choose a PDF, JPG, JPEG, or PNG file.",
  });
}

function validateReportMetadataSync(input: {
  fileName: string;
  contentType: string;
  sizeBytes?: number;
  requireSize?: boolean;
}): {
  fileName: string;
  contentType: AllowedReportMimeType;
  sizeBytes: number;
} {
  const fileName = input.fileName.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (
    !fileName ||
    fileName.length > 180 ||
    /[\\/]/.test(fileName) ||
    /<\s*\/?\s*script\b|javascript:|on[a-z]+\s*=|union\s+select/i.test(fileName)
  ) {
    throw new ApiClientError({
      status: 400,
      code: "BAD_REQUEST",
      message: "Report file name is invalid or exceeds 180 characters.",
    });
  }

  let expectedType: AllowedReportMimeType;
  try {
    expectedType = expectedMimeFromExtension(fileName);
  } catch {
    throw new ApiClientError({
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: "Only PDF, JPG, JPEG, and PNG reports are allowed.",
    });
  }

  // Android cloud document providers sometimes report generic application/octet-stream or omit mimeType.
  const rawType = input.contentType.trim().toLowerCase();
  const normalizedType = rawType === "application/octet-stream" ? "" : rawType;
  if (
    normalizedType &&
    (!ALLOWED_REPORT_MIME_TYPES.has(normalizedType as AllowedReportMimeType) ||
      normalizedType !== expectedType)
  ) {
    throw new ApiClientError({
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: "File extension and content type do not match.",
    });
  }

  const sizeBytes = input.sizeBytes ?? 0;
  if (input.requireSize !== false) {
    if (
      !Number.isFinite(sizeBytes) ||
      sizeBytes <= 0 ||
      sizeBytes > MAX_REPORT_SIZE_BYTES
    ) {
      throw new ApiClientError({
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        message: "Report file size must be between 1 byte and 5 MB.",
      });
    }
  }

  return {
    fileName,
    contentType: expectedType,
    sizeBytes: Math.trunc(sizeBytes),
  };
}

function bytesMatchMime(bytes: Uint8Array, mime: AllowedReportMimeType): boolean {
  if (mime === "application/pdf") return bytes.length >= 5 && [0x25, 0x50, 0x44, 0x46, 0x2d].every((v, i) => bytes[i] === v);
  if (mime === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => bytes[i] === v);
}

function uploadBlobWithProgress(params: {
  url: string;
  body: Blob;
  headers: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (progress: number) => void;
}): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    if (params.signal?.aborted) {
      reject(new ReportSessionAbortedError());
      return;
    }
    params.signal?.addEventListener("abort", abort, { once: true });
    request.open("PUT", params.url);
    for (const [name, value] of Object.entries(params.headers)) request.setRequestHeader(name, value);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) params.onProgress?.(Math.min(100, Math.round((event.loaded / event.total) * 100)));
    };
    request.onload = () => {
      params.signal?.removeEventListener("abort", abort);
      resolve({ ok: request.status >= 200 && request.status < 300, status: request.status });
    };
    request.onerror = () => {
      params.signal?.removeEventListener("abort", abort);
      reject(new ApiClientError({ status: 0, code: "NETWORK_ERROR", message: "Network connection lost while uploading the report.", isNetworkError: true }));
    };
    request.onabort = () => {
      params.signal?.removeEventListener("abort", abort);
      reject(params.signal?.aborted ? new ReportSessionAbortedError() : new Error("Report upload was cancelled."));
    };
    request.send(params.body);
  });
}

export async function validateSelectedReport(file: SelectedUploadFile): Promise<SelectedUploadFile & { contentType: AllowedReportMimeType; sizeBytes: number; headerBytes: Uint8Array }> {
  const meta = validateReportMetadataSync({
    fileName: file.fileName,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    requireSize: !file.uri,
  });

  let sizeBytes = meta.sizeBytes;
  let headerBytes = file.headerBytes;
  if (file.uri) {
    const local = new File(file.uri);
    if (!local.exists) {
      throw new ApiClientError({
        status: 400,
        code: "BAD_REQUEST",
        message: "The selected file is no longer available.",
      });
    }
    sizeBytes = local.size;
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_REPORT_SIZE_BYTES) {
      throw new ApiClientError({
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        message: "File size must be between 1 byte and 5 MB.",
      });
    }
    const handle = local.open(FileMode.ReadOnly);
    try {
      headerBytes = await handle.readBytes(16);
    } finally {
      handle.close();
    }
  } else if (file.body) {
    if (typeof Blob !== "undefined" && file.body instanceof Blob) {
      sizeBytes = file.body.size;
      const headSlice = file.body.slice(0, 16);
      if (typeof headSlice.arrayBuffer === "function") {
        headerBytes = new Uint8Array(await headSlice.arrayBuffer());
      } else if (typeof FileReader !== "undefined") {
        const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error ?? new Error("Unable to read file header"));
          reader.readAsArrayBuffer(headSlice);
        });
        headerBytes = new Uint8Array(buf);
      }
    } else {
      const rawBody = file.body as Uint8Array | string;
      const bytes = typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
      headerBytes = bytes.slice(0, 16);
    }
  }
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_REPORT_SIZE_BYTES) {
    throw new ApiClientError({
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      message: "File size must be between 1 byte and 5 MB.",
    });
  }
  if (!headerBytes || !bytesMatchMime(headerBytes, meta.contentType)) {
    throw new ApiClientError({
      status: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: "File contents do not match its PDF/JPG/PNG type.",
    });
  }
  return {
    ...file,
    fileName: meta.fileName,
    contentType: meta.contentType,
    sizeBytes,
    headerBytes,
  };
}

export type NativeRazorpayCheckoutRunner = (
  options: RazorpayOptions
) => Promise<PaymentSuccessData>;

export interface NormalizedRazorpaySdkError {
  cancelled: boolean;
  uncertainTimeout: boolean;
  errorCode: string;
  errorDescription: string;
  errorSource?: string;
  paymentId?: string;
  orderId?: string;
}

export type NativePaymentWorkflowResult =
  | {
      outcome: "verified";
      checkout: CreatePaymentOrderResponse["checkout"];
      verifyResponse: VerifyPaymentResponse;
    }
  | {
      outcome: "verification_pending";
      checkout: CreatePaymentOrderResponse["checkout"];
      paymentId?: string;
      reconciled?: AppointmentPaymentsResponse;
      errorMessage?: string;
      message: string;
    }
  | {
      outcome: "cancelled";
      checkout: CreatePaymentOrderResponse["checkout"];
      reconciled?: AppointmentPaymentsResponse;
      message: string;
    }
  | {
      outcome: "failed";
      checkout: CreatePaymentOrderResponse["checkout"];
      message: string;
    }
  | {
      outcome: "duplicate_ignored";
      checkout: CreatePaymentOrderResponse["checkout"];
      paymentId: string;
      message: string;
    };

export function validateReportSelection(input: {
  fileName: string;
  contentType: string;
  sizeBytes: number;
}): {
  fileName: string;
  contentType: AllowedReportMimeType;
  sizeBytes: number;
} {
  return validateReportMetadataSync({
    fileName: input.fileName,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    requireSize: true,
  });
}

export function requireOnlineConnectivity(
  isOnline: boolean,
  actionLabel: string
): void {
  if (!isOnline) {
    throw new ApiClientError({
      status: 0,
      code: "NETWORK_ERROR",
      message: `${actionLabel} requires an active internet connection and cannot be queued offline.`,
      isNetworkError: true,
    });
  }
}

/**
 * Online-only 3-step private S3 report upload:
 * 1) Request short-lived pre-signed PUT URL from backend.
 * 2) PUT bytes directly to S3 with backend-required headers.
 * 3) Confirm upload on backend.
 */
export async function uploadReportOnline(params: {
  portalApi: Pick<MobilePortalApi, "requestReportUploadUrl" | "confirmReportUpload">;
  appointmentId: string;
  file: SelectedUploadFile;
  isOnline: boolean;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  assertActiveSession?: () => void;
  pendingConfirmReportId?: string | null;
  onPendingConfirmReportId?: (reportId: string) => void;
  onProgress?: (progress: number) => void;
}): Promise<ConfirmReportUploadResponse> {
  requireOnlineConnectivity(params.isOnline, "Medical report upload");
  if (params.signal?.aborted) throw new ReportSessionAbortedError();
  params.assertActiveSession?.();
  const reqOptions = params.signal ? { signal: params.signal } : undefined;
  let reportId = params.pendingConfirmReportId ?? undefined;
  if (!reportId) {
    const validated = await validateSelectedReport(params.file);
    if (params.signal?.aborted) throw new ReportSessionAbortedError();
    params.assertActiveSession?.();
    let presigned: RequestReportUploadUrlResponse;
    try {
      presigned = reqOptions
        ? await params.portalApi.requestReportUploadUrl(
            params.appointmentId,
            {
              fileName: validated.fileName,
              contentType: validated.contentType,
              sizeBytes: validated.sizeBytes,
            },
            reqOptions
          )
        : await params.portalApi.requestReportUploadUrl(params.appointmentId, {
            fileName: validated.fileName,
            contentType: validated.contentType,
            sizeBytes: validated.sizeBytes,
          });
    } catch (urlErr) {
      if (params.signal?.aborted) {
        throw new ReportSessionAbortedError();
      }
      throw urlErr;
    }
    if (params.signal?.aborted) throw new ReportSessionAbortedError();
    params.assertActiveSession?.();
    if (!presigned.uploadUrl || !presigned.report?.reportId) {
      throw new ApiClientError({ status: 502, code: "INTERNAL_ERROR", message: "Upload service returned incomplete file details." });
    }
    reportId = presigned.report.reportId;
    const headers = { ...presigned.requiredHeaders, "Content-Type": validated.contentType };
    if (validated.uri && Platform.OS !== "web" && !params.fetchImpl) {
      const task = new File(validated.uri).createUploadTask(presigned.uploadUrl, {
        httpMethod: "PUT",
        uploadType: UploadType.BINARY_CONTENT,
        headers,
        signal: params.signal,
        sessionType: "foreground",
        onProgress: ({ bytesSent, totalBytes }) => {
          if (totalBytes > 0) params.onProgress?.(Math.min(100, Math.round((bytesSent / totalBytes) * 100)));
        },
      });
      let result: { status: number };
      try {
        result = await task.uploadAsync();
      } catch (uploadErr) {
        if (params.signal?.aborted) {
          throw new ReportSessionAbortedError();
        }
        throw uploadErr;
      }
      if (params.signal?.aborted) {
        throw new ReportSessionAbortedError();
      }
      if (result.status < 200 || result.status >= 300) {
        throw new ApiClientError({ status: result.status, code: "INTERNAL_ERROR", message: "Failed uploading report to secure storage." });
      }
      if (params.signal?.aborted) {
        throw new ReportSessionAbortedError();
      }
      params.onProgress?.(100);
    } else if (validated.body !== undefined) {
      let putRes: { ok: boolean; status: number };
      try {
        if (Platform.OS === "web" && !params.fetchImpl && typeof Blob !== "undefined" && validated.body instanceof Blob) {
          putRes = await uploadBlobWithProgress({ url: presigned.uploadUrl, body: validated.body, headers, signal: params.signal, onProgress: params.onProgress });
        } else {
          const fetchFn = params.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
          putRes = await fetchFn(presigned.uploadUrl, { method: "PUT", headers, body: validated.body as BodyInit, signal: params.signal });
        }
      } catch (putErr) {
        if (params.signal?.aborted) {
          throw new ReportSessionAbortedError();
        }
        throw putErr;
      }
      if (params.signal?.aborted) {
        throw new ReportSessionAbortedError();
      }
      if (!putRes.ok) throw new ApiClientError({ status: putRes.status, code: "INTERNAL_ERROR", message: "Failed uploading report to secure storage." });
      params.onProgress?.(100);
    } else {
      throw new ApiClientError({ status: 400, code: "BAD_REQUEST", message: "The selected file is not readable." });
    }
    if (params.signal?.aborted) throw new ReportSessionAbortedError();
    params.assertActiveSession?.();
    params.onPendingConfirmReportId?.(reportId);
    try { await params.file.cleanup?.(); } catch { /* Cleanup must not obscure server confirmation. */ }
  }
  if (params.signal?.aborted) throw new ReportSessionAbortedError();
  params.assertActiveSession?.();
  let confirmation: ConfirmReportUploadResponse;
  try {
    confirmation = reqOptions
      ? await params.portalApi.confirmReportUpload(
          params.appointmentId,
          reportId,
          reqOptions
        )
      : await params.portalApi.confirmReportUpload(
          params.appointmentId,
          reportId
        );
  } catch (confirmErr) {
    if (params.signal?.aborted) {
      throw new ReportSessionAbortedError();
    }
    throw confirmErr;
  }
  if (params.signal?.aborted) throw new ReportSessionAbortedError();
  params.assertActiveSession?.();
  return confirmation;
}

/**
 * Online-only authorized report download via short-lived pre-signed URL.
 * Never persists raw report files or signed URLs in SQLite or public directories.
 */
export async function openAuthorizedReportDownloadOnline(params: {
  portalApi: Pick<MobilePortalApi, "getReportDownloadUrl">;
  appointmentId: string;
  reportId: string;
  isOnline: boolean;
  openUrlImpl?: (url: string) => Promise<unknown>;
  assertActiveSession?: () => void;
}): Promise<ReportDownloadUrlResponse> {
  requireOnlineConnectivity(params.isOnline, "Medical report download");
  params.assertActiveSession?.();
  const res = await params.portalApi.getReportDownloadUrl(
    params.appointmentId,
    params.reportId
  );
  params.assertActiveSession?.();
  const opener =
    params.openUrlImpl ?? ((url: string) => WebBrowser.openBrowserAsync(url));
  await opener(res.downloadUrl);
  params.assertActiveSession?.();
  return res;
}

/**
 * Lazy native module loader for `react-native-razorpay` so Web bundles and
 * offline unit environments do not instantiate `NativeEventEmitter(undefined)` at import time.
 */
export async function defaultNativeRazorpayCheckoutRunner(
  options: RazorpayOptions
): Promise<PaymentSuccessData> {
  if (Platform.OS === "web") {
    throw new ApiClientError({
      status: 400,
      code: "BAD_REQUEST",
      message:
        "Official Razorpay Native Checkout SDK runs on Android/iOS native builds; use an Android APK or development build.",
    });
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("react-native-razorpay") as
    | {
        default?: { open?: NativeRazorpayCheckoutRunner };
        open?: NativeRazorpayCheckoutRunner;
      }
    | undefined;
  const sdk = mod?.default ?? mod;
  if (!sdk || typeof sdk.open !== "function") {
    throw new ApiClientError({
      status: 500,
      code: "INTERNAL_ERROR",
      message:
        "Razorpay native module is unavailable in this runtime. Build with Expo prebuild / EAS APK.",
    });
  }
  return sdk.open(options);
}

export function classifyRazorpaySdkError(
  err: unknown
): NormalizedRazorpaySdkError {
  if (!err || typeof err !== "object") {
    const desc =
      err instanceof Error ? err.message : "Payment checkout failed.";
    const uncertainTimeout = /timeout|timed\s*out|network|econn|offline/i.test(
      desc
    );
    return {
      cancelled: false,
      uncertainTimeout,
      errorCode: uncertainTimeout ? "CHECKOUT_TIMEOUT" : "SDK_ERROR",
      errorDescription: desc.slice(0, 250),
    };
  }

  const raw = err as Record<string, unknown>;
  // Razorpay iOS nests native response fields under `details`
  const details =
    raw.details && typeof raw.details === "object"
      ? (raw.details as Record<string, unknown>)
      : undefined;
  const detailsError =
    details?.error && typeof details.error === "object"
      ? (details.error as Record<string, unknown>)
      : undefined;

  const rawCode = raw.code;
  const codeNum =
    typeof rawCode === "number"
      ? rawCode
      : typeof rawCode === "string" && rawCode.trim() !== ""
        ? Number(rawCode)
        : Number.NaN;

  let reason =
    typeof raw.reason === "string"
      ? raw.reason.trim()
      : typeof details?.reason === "string"
        ? details.reason.trim()
        : typeof detailsError?.reason === "string"
          ? detailsError.reason.trim()
          : "";
  let source =
    typeof raw.source === "string" && raw.source.trim()
      ? raw.source.trim()
      : typeof details?.source === "string" && details.source.trim()
        ? details.source.trim()
        : typeof detailsError?.source === "string" && detailsError.source.trim()
          ? detailsError.source.trim()
          : undefined;
  let description =
    typeof raw.description === "string" && raw.description.trim()
      ? raw.description.trim()
      : typeof detailsError?.description === "string" &&
          detailsError.description.trim()
        ? detailsError.description.trim()
        : typeof raw.message === "string" && raw.message.trim()
          ? raw.message.trim()
          : "Payment checkout was not completed.";

  let embeddedErrorCode: string | undefined;

  // Android SDK occasionally embeds JSON inside `description`
  if (description.startsWith("{")) {
    try {
      const parsed = JSON.parse(description) as {
        error?: {
          description?: string;
          reason?: string;
          code?: string;
          source?: string;
        };
      };
      if (parsed.error?.description) {
        description = parsed.error.description.trim();
      }
      if (!reason && typeof parsed.error?.reason === "string") {
        reason = parsed.error.reason.trim();
      }
      if (!source && typeof parsed.error?.source === "string") {
        source = parsed.error.source.trim();
      }
      if (typeof parsed.error?.code === "string") {
        embeddedErrorCode = parsed.error.code.trim();
      }
    } catch {
      // Preserve readable fallback
    }
  }

  const metadata =
    raw.metadata && typeof raw.metadata === "object"
      ? (raw.metadata as Record<string, unknown>)
      : details?.metadata && typeof details.metadata === "object"
        ? (details.metadata as Record<string, unknown>)
        : undefined;
  const paymentIdRaw =
    typeof metadata?.payment_id === "string"
      ? metadata.payment_id.trim()
      : undefined;
  const paymentId =
    paymentIdRaw && RAZORPAY_PAYMENT_ID_RE.test(paymentIdRaw)
      ? paymentIdRaw
      : undefined;
  const orderId =
    typeof metadata?.order_id === "string" ? metadata.order_id.trim() : undefined;

  const lowerReason = reason.toLowerCase();
  const hasGatewaySource = Boolean(
    source && source.toLowerCase() !== "customer"
  );
  const looksLikeTimeoutOrNetwork =
    /timeout|timed\s*out|network\s*error|connection\s*lost|unable\s*to\s*reach|offline|econn/i.test(
      description
    ) ||
    lowerReason === "network_error" ||
    embeddedErrorCode === "NETWORK_ERROR";
  const looksLikeUserCancelDesc =
    /payment\s*cancel(?:led|ed)|cancelled\s*by\s*user|canceled\s*by\s*user|user\s*cancel(?:led|ed)|modal\s*dismissed/i.test(
      description
    ) || /^(?:payment\s*)?cancel(?:led|ed)$/i.test(description);

  // Android Checkout.PAYMENT_CANCELED = 0, NETWORK_ERROR = 2.
  // iOS SDK may emit code = 2 with "Payment Cancelled" description.
  // Gateway/bank failures (`source: "bank"`, etc.) containing "cancelled" are NOT user cancellations.
  const cancelled =
    lowerReason === "payment_cancelled" ||
    (!hasGatewaySource &&
      !looksLikeTimeoutOrNetwork &&
      (codeNum === 0 ||
        (codeNum === 2 && looksLikeUserCancelDesc) ||
        looksLikeUserCancelDesc));

  // Do not treat uncertain network/timeout SDK results (e.g. Android code 2 NETWORK_ERROR) as permanent failures.
  const uncertainTimeout =
    !cancelled &&
    (looksLikeTimeoutOrNetwork ||
      (codeNum === 2 && !hasGatewaySource && !looksLikeUserCancelDesc));

  return {
    cancelled,
    uncertainTimeout,
    errorCode: cancelled
      ? "PAYMENT_CANCELLED"
      : uncertainTimeout
        ? "CHECKOUT_TIMEOUT"
        : typeof rawCode === "string" && rawCode.trim()
          ? rawCode.trim().slice(0, 64)
          : Number.isFinite(codeNum)
            ? `RZP_${codeNum}`
            : reason || "PAYMENT_FAILED",
    errorDescription: description.slice(0, 250),
    ...(source ? { errorSource: source.slice(0, 64) } : {}),
    ...(paymentId ? { paymentId } : {}),
    ...(orderId ? { orderId } : {}),
  };
}

/**
 * Online-only Razorpay Test Mode order creation.
 * Never queues payment operations or stores Razorpay payment credentials offline.
 */
export async function createPaymentOrderOnline(params: {
  portalApi: Pick<MobilePortalApi, "createPaymentOrder">;
  appointmentId: string;
  isOnline: boolean;
  idempotencyKey?: string;
}): Promise<CreatePaymentOrderResponse> {
  requireOnlineConnectivity(params.isOnline, "Razorpay Test Mode payment");
  return params.portalApi.createPaymentOrder(
    params.appointmentId,
    params.idempotencyKey
  );
}

export async function verifyRazorpayPaymentOnline(params: {
  portalApi: Pick<MobilePortalApi, "verifyPayment">;
  appointmentId: string;
  isOnline: boolean;
  payload: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  };
}): Promise<VerifyPaymentResponse> {
  requireOnlineConnectivity(params.isOnline, "Payment signature verification");
  return params.portalApi.verifyPayment(params.appointmentId, params.payload);
}

export async function recordRazorpayFailureOnline(params: {
  portalApi: Pick<MobilePortalApi, "recordPaymentFailure">;
  appointmentId: string;
  isOnline: boolean;
  idempotencyKey?: string;
  payload: {
    razorpay_order_id: string;
    razorpay_payment_id?: string;
    errorCode?: string;
    errorDescription?: string;
    errorSource?: string;
  };
}): Promise<RecordPaymentFailureResponse> {
  requireOnlineConnectivity(params.isOnline, "Recording payment failure");
  return params.portalApi.recordPaymentFailure(
    params.appointmentId,
    params.payload,
    params.idempotencyKey
  );
}

/**
 * COE Section 7 Native Razorpay Checkout Sequence:
 * 1. Create or reuse authoritative server order (`POST /payments/order`).
 * 2. Launch official native `RazorpayCheckout.open` with backend keyId, order_id & immutable amountPaise.
 * 3. Revalidate caller session/user ownership on return (handling backgrounding/account switching).
 * 4. Deduplicate repeated SDK callbacks and verify signature on backend (`POST /payments/verify`).
 * 5. Never display success on SDK callback alone; handle cancel, failure, and network/timeout cleanly.
 */
export async function executeNativeRazorpayCheckoutFlow(params: {
  portalApi: Pick<
    MobilePortalApi,
    | "createPaymentOrder"
    | "verifyPayment"
    | "recordPaymentFailure"
    | "listAppointmentPayments"
  >;
  appointmentId: string;
  isOnline: boolean;
  assertActiveSession: () => void;
  checkoutMeta: {
    doctorName: string;
    specialty?: string;
    patientName: string;
    patientEmail: string;
  };
  createOrderIdempotencyKey?: string;
  failIdempotencyKey?: string;
  openNativeCheckout?: NativeRazorpayCheckoutRunner;
  processedPaymentKeys?: Set<string>;
}): Promise<NativePaymentWorkflowResult> {
  requireOnlineConnectivity(params.isOnline, "Razorpay Test Mode payment");
  params.assertActiveSession();

  const orderRes = await createPaymentOrderOnline({
    portalApi: params.portalApi,
    appointmentId: params.appointmentId,
    isOnline: params.isOnline,
    idempotencyKey:
      params.createOrderIdempotencyKey ?? generateIdempotencyKey("mob-pay"),
  });

  params.assertActiveSession();

  const checkout = orderRes.checkout;
  const keyId = typeof checkout?.keyId === "string" ? checkout.keyId.trim() : "";
  const orderId =
    typeof checkout?.orderId === "string" ? checkout.orderId.trim() : "";
  if (
    !keyId ||
    !orderId.startsWith("order_") ||
    !Number.isInteger(checkout?.amountPaise) ||
    checkout.amountPaise <= 0 ||
    checkout.currency !== "INR" ||
    (checkout.appointmentId && checkout.appointmentId !== params.appointmentId)
  ) {
    throw new ApiClientError({
      status: 502,
      code: "INTERNAL_ERROR",
      message: "Backend returned incomplete Razorpay checkout order metadata.",
    });
  }

  const options: RazorpayOptions = {
    key: keyId,
    order_id: orderId,
    amount: checkout.amountPaise,
    currency: checkout.currency,
    name: "Doctor Appointment System",
    description: `Consultation with ${params.checkoutMeta.doctorName}`,
    prefill: {
      name: params.checkoutMeta.patientName,
      email: params.checkoutMeta.patientEmail,
    },
    retry: {
      enabled: false,
    },
    theme: {
      color: "#0F4C81",
    },
  };

  const openCheckout =
    params.openNativeCheckout ?? defaultNativeRazorpayCheckoutRunner;

  const reconcilePaymentsSafely = async (): Promise<
    AppointmentPaymentsResponse | undefined
  > => {
    try {
      const reconciled = await params.portalApi.listAppointmentPayments(
        params.appointmentId,
        { limit: 20 }
      );
      params.assertActiveSession();
      return reconciled;
    } catch (reconcileErr) {
      if (reconcileErr instanceof PaymentSessionAbortedError) {
        throw reconcileErr;
      }
      params.assertActiveSession();
      return undefined;
    }
  };

  let sdkResult: PaymentSuccessData;
  try {
    sdkResult = await openCheckout(options);
  } catch (sdkErr) {
    params.assertActiveSession();
    const classified = classifyRazorpaySdkError(sdkErr);

    if (classified.cancelled) {
      // Reconcile server state safely in case webhook captured before modal dismissed
      const reconciled = await reconcilePaymentsSafely();
      if (
        reconciled?.order?.orderStatus === "PAID" ||
        reconciled?.order?.appointmentPaymentStatus === "PAID"
      ) {
        return {
          outcome: "verified",
          checkout,
          verifyResponse: {
            paymentOrder: reconciled.order,
            appointmentPaymentStatus: "PAID",
            alreadyPaid: true,
          },
        };
      }
      return {
        outcome: "cancelled",
        checkout,
        ...(reconciled ? { reconciled } : {}),
        message: "Payment checkout cancelled. No payment was confirmed.",
      };
    }

    if (classified.uncertainTimeout) {
      // Never mark payment FAILED on timeout or network uncertainty inside CheckoutActivity
      const reconciled = await reconcilePaymentsSafely();
      if (
        reconciled?.order?.orderStatus === "PAID" ||
        reconciled?.order?.appointmentPaymentStatus === "PAID"
      ) {
        return {
          outcome: "verified",
          checkout,
          verifyResponse: {
            paymentOrder: reconciled.order,
            appointmentPaymentStatus: "PAID",
            alreadyPaid: true,
          },
        };
      }
      return {
        outcome: "verification_pending",
        checkout,
        ...(classified.paymentId ? { paymentId: classified.paymentId } : {}),
        ...(reconciled ? { reconciled } : {}),
        message:
          "Checkout timed out or lost connectivity before confirmation. Tap Reconcile Payment Status to check final server status.",
      };
    }

    try {
      await recordRazorpayFailureOnline({
        portalApi: params.portalApi,
        appointmentId: params.appointmentId,
        isOnline: true,
        idempotencyKey:
          params.failIdempotencyKey ?? generateIdempotencyKey("mob-pay-fail"),
        payload: {
          razorpay_order_id: checkout.orderId,
          ...(classified.paymentId
            ? { razorpay_payment_id: classified.paymentId }
            : {}),
          errorCode: classified.errorCode,
          errorDescription: classified.errorDescription,
          ...(classified.errorSource
            ? { errorSource: classified.errorSource }
            : {}),
        },
      });
      params.assertActiveSession();
    } catch (failReportErr) {
      if (failReportErr instanceof PaymentSessionAbortedError) {
        throw failReportErr;
      }
      params.assertActiveSession();
      // Preserve original payment failure message if recording telemetry fails
    }

    return {
      outcome: "failed",
      checkout,
      message: classified.errorDescription,
    };
  }

  // Revalidate active user/session after returning from native CheckoutActivity
  params.assertActiveSession();

  const paymentId = sdkResult?.razorpay_payment_id?.trim() ?? "";
  const signature = sdkResult?.razorpay_signature?.trim() ?? "";
  const returnedOrderId = sdkResult?.razorpay_order_id?.trim() || checkout.orderId;

  if (returnedOrderId !== checkout.orderId) {
    throw new ApiClientError({
      status: 409,
      code: "CONFLICT",
      message:
        "Razorpay checkout returned a mismatched order ID; refusing verification.",
    });
  }

  if (!RAZORPAY_PAYMENT_ID_RE.test(paymentId) || signature.length < 16) {
    throw new ApiClientError({
      status: 400,
      code: "BAD_REQUEST",
      message: "Incomplete payment proof returned by Razorpay Checkout SDK.",
    });
  }

  const dedupeKey = `${checkout.orderId}:${paymentId}`;
  const processedSet = params.processedPaymentKeys;
  let tokenMap: Map<string, symbol> | undefined;
  const ownershipToken = Symbol(dedupeKey);

  if (processedSet) {
    tokenMap = getInFlightTokenMap(processedSet);
    if (processedSet.has(dedupeKey) || tokenMap.has(dedupeKey)) {
      return {
        outcome: "duplicate_ignored",
        checkout,
        paymentId,
        message:
          "Duplicate payment verification callback ignored; checking server status.",
      };
    }
    processedSet.add(dedupeKey);
    tokenMap.set(dedupeKey, ownershipToken);
  }

  const releaseDedupeOnRetryableFailure = () => {
    if (!processedSet || !tokenMap) return;
    if (tokenMap.get(dedupeKey) === ownershipToken) {
      tokenMap.delete(dedupeKey);
      processedSet.delete(dedupeKey);
    }
  };

  try {
    const verifyRes = await verifyRazorpayPaymentOnline({
      portalApi: params.portalApi,
      appointmentId: params.appointmentId,
      isOnline: true,
      payload: {
        razorpay_order_id: checkout.orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signature,
      },
    });

    // Revalidate active user/session AFTER async verification completes
    params.assertActiveSession();

    if (
      verifyRes.appointmentPaymentStatus !== "PAID" &&
      verifyRes.paymentOrder.orderStatus !== "PAID"
    ) {
      if (tokenMap?.get(dedupeKey) === ownershipToken) {
        tokenMap.delete(dedupeKey);
      }
      return {
        outcome: "verification_pending",
        checkout,
        paymentId,
        message: `Backend reported payment status ${verifyRes.appointmentPaymentStatus}. Refresh to reconcile.`,
      };
    }

    if (tokenMap?.get(dedupeKey) === ownershipToken) {
      tokenMap.delete(dedupeKey);
    }
    return {
      outcome: "verified",
      checkout,
      verifyResponse: verifyRes,
    };
  } catch (verifyErr) {
    if (verifyErr instanceof PaymentSessionAbortedError) {
      releaseDedupeOnRetryableFailure();
      throw verifyErr;
    }

    try {
      params.assertActiveSession();
    } catch (abortErr) {
      releaseDedupeOnRetryableFailure();
      throw abortErr;
    }

    if (
      verifyErr instanceof ApiClientError &&
      (verifyErr.isNetworkError || verifyErr.isTimeout)
    ) {
      // Allow re-attempt / reconciliation when network or timeout interrupted verification
      releaseDedupeOnRetryableFailure();
      return {
        outcome: "verification_pending",
        checkout,
        paymentId,
        message:
          "Payment authorization finished, but server verification timed out or lost connectivity. Tap Reconcile Payment Status to check final status.",
      };
    }

    if (
      verifyErr instanceof ApiClientError &&
      (verifyErr.status === 409 || verifyErr.status >= 500)
    ) {
      releaseDedupeOnRetryableFailure();
      const reconciled = await reconcilePaymentsSafely();
      if (
        reconciled?.order?.orderStatus === "PAID" ||
        reconciled?.order?.appointmentPaymentStatus === "PAID"
      ) {
        if (processedSet) {
          processedSet.add(dedupeKey);
        }
        return {
          outcome: "verified",
          checkout,
          verifyResponse: {
            paymentOrder: reconciled.order,
            appointmentPaymentStatus: "PAID",
            alreadyPaid: true,
          },
        };
      }
      if (reconciled?.order?.appointmentPaymentStatus === "FAILED") {
        return {
          outcome: "failed",
          checkout,
          message: verifyErr.message,
        };
      }
      return {
        outcome: "verification_pending",
        checkout,
        paymentId,
        ...(reconciled ? { reconciled } : {}),
        errorMessage: verifyErr.message,
        message: `${verifyErr.message} Tap Reconcile Payment Status to check final status.`,
      };
    }

    releaseDedupeOnRetryableFailure();
    throw verifyErr;
  }
}

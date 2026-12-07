import * as DocumentPicker from "expo-document-picker";
import {
  FileMode,
  UploadType,
} from "expo-file-system";
import { createMobileApiClient } from "@/services/api/apiClient";
import {
  pickReportDocument,
  openAuthorizedReportDownloadOnline,
  ReportSessionAbortedError,
  uploadReportOnline,
  validateSelectedReport,
} from "@/services/api/mediaAndPayments";
import { createMobilePortalApi, type MobilePortalApi } from "@/services/api/portalApi";
import {
  SecureSessionManager,
  type SecureStoreAdapter,
} from "@/services/auth/secureSession";

jest.mock("expo-document-picker", () => ({ getDocumentAsync: jest.fn() }));
const mockFileInstances: Array<{ uri: string; open: jest.Mock; createUploadTask: jest.Mock }> = [];
const mockHandleCloseSpies: jest.Mock[] = [];
let mockThrowOnOpen = false;
let mockThrowOnReadBytes = false;
let mockNextFileSize = 32;
let mockNextFileExists = true;
let mockNativeUploadResult: { status: number; body: string; headers: Record<string, string> } = {
  status: 200,
  body: "",
  headers: {},
};
jest.mock("expo-file-system", () => {
  class MockFile {
    uri: string;
    exists = mockNextFileExists;
    size = mockNextFileSize;
    delete = jest.fn();
    open = jest.fn(() => {
      if (mockThrowOnOpen) { mockThrowOnOpen = false; throw new Error("read denied"); }
      const close = jest.fn();
      mockHandleCloseSpies.push(close);
      return {
        readBytes: async () => {
          if (mockThrowOnReadBytes) {
            mockThrowOnReadBytes = false;
            throw new Error("readBytes I/O failure");
          }
          return new Uint8Array([37, 80, 68, 70, 45]);
        },
        close,
      };
    });
    createUploadTask = jest.fn((_url: string, options: { onProgress?: (p: { bytesSent: number; totalBytes: number }) => void }) => ({
      uploadAsync: async () => {
        options.onProgress?.({ bytesSent: 16, totalBytes: 32 });
        return mockNativeUploadResult;
      },
    }));
    constructor(uri: string) { this.uri = uri; mockFileInstances.push(this); }
  }
  return { File: MockFile, FileMode: { ReadOnly: "r" }, UploadType: { BINARY_CONTENT: 0 } };
});

const pdf = Uint8Array.from([37, 80, 68, 70, 45, 49]);
const jpg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const makeFile = (fileName: string, contentType: string, body = pdf, sizeBytes = 32) => ({ fileName, contentType, sizeBytes, body });

function api(overrides: Partial<MobilePortalApi> = {}) {
  return {
    requestReportUploadUrl: jest.fn(async () => ({ report: { reportId: "report-1" }, uploadUrl: "https://private-s3.example/upload?signature=secret", requiredHeaders: { "x-amz-server-side-encryption": "AES256" }, expiresInSeconds: 300 })),
    confirmReportUpload: jest.fn(async () => ({ report: { reportId: "report-1", fileName: "lab.pdf", status: "CONFIRMED" }, idempotent: false })),
    ...overrides,
  } as unknown as Pick<MobilePortalApi, "requestReportUploadUrl" | "confirmReportUpload">;
}

describe("Native document picker report uploads (mocked Expo modules)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHandleCloseSpies.length = 0;
    mockThrowOnOpen = false;
    mockThrowOnReadBytes = false;
    mockNextFileSize = 32;
    mockNextFileExists = true;
    mockNativeUploadResult = { status: 200, body: "", headers: {} };
  });

  it.each([
    ["lab.pdf", "application/pdf", pdf],
    ["image.jpg", "image/jpeg", jpg],
    ["image.png", "image/png", png],
  ])("validates %s using its signature", async (fileName, mime, bytes) => {
    await expect(validateSelectedReport(makeFile(fileName, mime, bytes))).resolves.toMatchObject({ contentType: mime });
  });

  it("rejects unsupported, spoofed, MIME-mismatched, XSS filename, and oversized selections, while allowing Android generic octet-stream when extension and signature match", async () => {
    await expect(validateSelectedReport(makeFile("bad.exe", "application/pdf"))).rejects.toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
    await expect(validateSelectedReport(makeFile("<script>alert(1)</script>.pdf", "application/pdf"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(validateSelectedReport(makeFile("fake.pdf", "application/pdf", png))).rejects.toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
    await expect(validateSelectedReport(makeFile("fake.pdf", "image/png", pdf))).rejects.toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
    await expect(validateSelectedReport(makeFile("huge.pdf", "application/pdf", pdf, 5 * 1024 * 1024 + 1))).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    await expect(validateSelectedReport(makeFile("scan.pdf", "application/octet-stream", pdf, 64))).resolves.toMatchObject({ contentType: "application/pdf" });

    // Oversized asset metadata from picker is immediately rejected & cleaned up before reading bytes
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValueOnce({
      canceled: false,
      assets: [{ name: "huge.pdf", uri: "file:///cache/huge.pdf", size: 6 * 1024 * 1024, mimeType: "application/pdf" }],
    });
    await expect(pickReportDocument()).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(mockFileInstances.at(-1)?.uri).toBe("file:///cache/huge.pdf");
    expect((mockFileInstances.at(-1) as unknown as { delete: jest.Mock }).delete).toHaveBeenCalledTimes(1);
  });

  it("normalizes picker cancellation, missing URI, and removes its private cached copy", async () => {
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValueOnce({ canceled: true, assets: [] });
    await expect(pickReportDocument()).resolves.toBeNull();
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValueOnce({ canceled: false, assets: [{ name: "lost.pdf" }] });
    await expect(pickReportDocument()).rejects.toThrow("could not be opened");
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValueOnce({ canceled: false, assets: [{ name: "lab.pdf", uri: "file:///cache/lab.pdf", size: 32, mimeType: "application/pdf" }] });
    const file = await pickReportDocument();
    await file?.cleanup?.();
    expect(mockFileInstances.at(-1)?.uri).toBe("file:///cache/lab.pdf");
  });

  it("surfaces picker errors and native filesystem read errors", async () => {
    (DocumentPicker.getDocumentAsync as jest.Mock).mockRejectedValueOnce(new Error("picker unavailable"));
    await expect(pickReportDocument()).rejects.toThrow("picker unavailable");
    const file = { ...makeFile("native.pdf", "application/pdf"), uri: "file:///cache/native.pdf" };
    mockThrowOnOpen = true;
    await expect(validateSelectedReport(file)).rejects.toThrow("read denied");
    expect(FileMode.ReadOnly).toBe("r");
  });

  it("checks cached native size and file readability before reading bytes", async () => {
    (DocumentPicker.getDocumentAsync as jest.Mock).mockResolvedValueOnce({ canceled: false, assets: [{ name: "native.pdf", uri: "file:///cache/native.pdf", mimeType: "application/pdf" }] });
    const picked = await pickReportDocument();
    mockNextFileSize = 5 * 1024 * 1024 + 1;
    await expect(validateSelectedReport(picked!)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    mockNextFileSize = 32;
    mockNextFileExists = false;
    await expect(validateSelectedReport(picked!)).rejects.toThrow("no longer available");
    mockNextFileExists = true;
  });

  it("uploads native files as binary with progress and confirms on the backend", async () => {
    const portalApi = api();
    const progress = jest.fn();
    const file = { ...makeFile("native.pdf", "application/pdf"), uri: "file:///cache/native.pdf" };
    const result = await uploadReportOnline({ portalApi, appointmentId: "appt-1", file, isOnline: true, onProgress: progress });
    expect(mockFileInstances.at(-1)!.createUploadTask).toHaveBeenCalledWith(
      "https://private-s3.example/upload?signature=secret",
      expect.objectContaining({ httpMethod: "PUT", uploadType: UploadType.BINARY_CONTENT, sessionType: "foreground" })
    );
    expect(progress).toHaveBeenCalledWith(50);
    expect(portalApi.confirmReportUpload).toHaveBeenCalledWith("appt-1", "report-1");
    expect(result.report.status).toBe("CONFIRMED");
  });

  it("does not request another upload URL or PUT when retrying confirmation", async () => {
    const portalApi = api({ confirmReportUpload: jest.fn().mockRejectedValueOnce(new Error("temporary confirm failure")) });
    const cleanup = jest.fn();
    const file = { ...makeFile("lab.pdf", "application/pdf"), uri: undefined, cleanup };
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200 }) as Response);
    let pendingId: string | null = null;
    await expect(uploadReportOnline({ portalApi, appointmentId: "appt-1", file, isOnline: true, fetchImpl, onPendingConfirmReportId: (id) => { pendingId = id; } })).rejects.toThrow("temporary confirm failure");
    expect(pendingId).toBe("report-1");
    expect(cleanup).toHaveBeenCalledTimes(1);
    await uploadReportOnline({ portalApi, appointmentId: "appt-1", file, isOnline: true, fetchImpl, pendingConfirmReportId: pendingId });
    expect(portalApi.requestReportUploadUrl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(portalApi.confirmReportUpload).toHaveBeenCalledTimes(2);
  });

  it("keeps URL, S3 PUT, confirmation, and session failures distinguishable", async () => {
    const file = makeFile("lab.pdf", "application/pdf");
    const urlFailure = api({ requestReportUploadUrl: jest.fn().mockRejectedValue(new Error("upload URL denied")) });
    await expect(uploadReportOnline({ portalApi: urlFailure, appointmentId: "appt-1", file, isOnline: true })).rejects.toThrow("upload URL denied");
    const portalApi = api();
    await expect(uploadReportOnline({ portalApi, appointmentId: "appt-1", file, isOnline: true, fetchImpl: (async () => ({ ok: false, status: 403 })) as unknown as typeof fetch })).rejects.toMatchObject({ status: 403 });
    const assertActiveSession = jest.fn(() => { throw new ReportSessionAbortedError(); });
    await expect(uploadReportOnline({ portalApi, appointmentId: "appt-1", file, isOnline: true, assertActiveSession })).rejects.toBeInstanceOf(ReportSessionAbortedError);
  });

  it("does not upload when offline or already cancelled", async () => {
    const portalApi = api();
    await expect(uploadReportOnline({ portalApi, appointmentId: "appt-1", file: makeFile("lab.pdf", "application/pdf"), isOnline: false })).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    const controller = new AbortController();
    controller.abort();
    await expect(uploadReportOnline({ portalApi, appointmentId: "appt-1", file: makeFile("lab.pdf", "application/pdf"), isOnline: true, signal: controller.signal })).rejects.toBeTruthy();
  });

  it("rechecks ownership/session after upload URL and before opening an authorized download", async () => {
    let active = true;
    const uploadUrlApi = api({ requestReportUploadUrl: jest.fn(async () => {
      active = false;
      return { report: { reportId: "report-1" }, uploadUrl: "https://s3.example/upload", requiredHeaders: {}, expiresInSeconds: 300 } as never;
    }) });
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200 }) as Response);
    await expect(uploadReportOnline({
      portalApi: uploadUrlApi, appointmentId: "appt-1", file: makeFile("lab.pdf", "application/pdf"), isOnline: true, fetchImpl,
      assertActiveSession: () => { if (!active) throw new ReportSessionAbortedError(); },
    })).rejects.toBeInstanceOf(ReportSessionAbortedError);
    expect(fetchImpl).not.toHaveBeenCalled();
    const openUrl = jest.fn();
    await expect(openAuthorizedReportDownloadOnline({
      portalApi: { getReportDownloadUrl: jest.fn(async () => ({ report: {} as never, downloadUrl: "https://private-s3.example/download?secret", expiresInSeconds: 120 })) } as never,
      appointmentId: "appt-1", reportId: "report-1", isOnline: true, openUrlImpl: openUrl,
      assertActiveSession: () => { throw new ReportSessionAbortedError(); },
    })).rejects.toBeInstanceOf(ReportSessionAbortedError);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("closes native FileHandle in finally when readBytes() throws", async () => {
    mockThrowOnReadBytes = true;
    const file = { ...makeFile("native.pdf", "application/pdf"), uri: "file:///cache/read-err.pdf" };
    await expect(validateSelectedReport(file)).rejects.toThrow("readBytes I/O failure");
    expect(mockHandleCloseSpies).toHaveLength(1);
    expect(mockHandleCloseSpies[0]).toHaveBeenCalledTimes(1);
  });

  it("rejects native S3 upload HTTP 403 and never sets pending confirmation or calls /confirm", async () => {
    mockNativeUploadResult = { status: 403, body: "AccessDenied", headers: {} };
    const portalApi = api();
    const onPendingConfirm = jest.fn();
    const cleanup = jest.fn();
    const file = { ...makeFile("native.pdf", "application/pdf"), uri: "file:///cache/s3-403.pdf", cleanup };

    await expect(
      uploadReportOnline({
        portalApi,
        appointmentId: "appt-1",
        file,
        isOnline: true,
        onPendingConfirmReportId: onPendingConfirm,
      })
    ).rejects.toMatchObject({ status: 403 });

    expect(onPendingConfirm).not.toHaveBeenCalled();
    expect(portalApi.confirmReportUpload).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("propagates AbortSignal to underlying /upload-url and /confirm HTTP requests and cancels cleanly", async () => {
    const storeMap = new Map<string, string>();
    const store: SecureStoreAdapter = {
      async getItemAsync(k) { return storeMap.get(k) ?? null; },
      async setItemAsync(k, v) { storeMap.set(k, v); },
      async deleteItemAsync(k) { storeMap.delete(k); },
    };
    const session = new SecureSessionManager({ store });
    await session.setLoginTokens({
      accessToken: "token-123",
      idToken: "id-123",
      refreshToken: "ref-123",
      expiresIn: 3600,
      user: { userId: "pat-1", email: "pat@example.com", name: "Pat", role: "PATIENT" },
    });

    // 1. Cancel while /upload-url is in flight
    const urlSignals: AbortSignal[] = [];
    let markUrlStarted!: () => void;
    const urlStarted = new Promise<void>((resolve) => {
      markUrlStarted = resolve;
    });
    const fetchUrlCancel = jest.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) urlSignals.push(init.signal);
      markUrlStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const realPortal1 = createMobilePortalApi({
      apiClient: createMobileApiClient({
        apiBaseUrl: "https://api.example.com",
        sessionManager: session,
        fetchImpl: fetchUrlCancel as unknown as typeof fetch,
      }),
    });
    const controller1 = new AbortController();
    const pendingUrl = jest.fn();
    const promise1 = uploadReportOnline({
      portalApi: realPortal1,
      appointmentId: "appt-1",
      file: makeFile("lab.pdf", "application/pdf"),
      isOnline: true,
      signal: controller1.signal,
      onPendingConfirmReportId: pendingUrl,
    });
    await urlStarted;
    controller1.abort();
    await expect(promise1).rejects.toBeInstanceOf(ReportSessionAbortedError);
    expect(urlSignals).toHaveLength(1);
    expect(urlSignals[0].aborted).toBe(true);
    expect(pendingUrl).not.toHaveBeenCalled();

    // 2. Cancel while /confirm is in flight
    const confirmSignals: AbortSignal[] = [];
    let markConfirmStarted!: () => void;
    const confirmStarted = new Promise<void>((resolve) => {
      markConfirmStarted = resolve;
    });
    const fetchConfirmCancel = jest.fn((url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/upload-url")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              report: { reportId: "rpt-cancel-confirm" },
              uploadUrl: "https://private-s3.example/upload",
              requiredHeaders: {},
              expiresInSeconds: 300,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      if (init?.signal) confirmSignals.push(init.signal);
      markConfirmStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const realPortal2 = createMobilePortalApi({
      apiClient: createMobileApiClient({
        apiBaseUrl: "https://api.example.com",
        sessionManager: session,
        fetchImpl: fetchConfirmCancel as unknown as typeof fetch,
      }),
    });
    const controller2 = new AbortController();
    const s3Fetch = jest.fn(async () => ({ ok: true, status: 200 }) as Response);
    const promise2 = uploadReportOnline({
      portalApi: realPortal2,
      appointmentId: "appt-1",
      file: makeFile("lab.pdf", "application/pdf"),
      isOnline: true,
      fetchImpl: s3Fetch as unknown as typeof fetch,
      signal: controller2.signal,
    });
    await confirmStarted;
    expect(confirmSignals).toHaveLength(1);
    controller2.abort();
    await expect(promise2).rejects.toBeInstanceOf(ReportSessionAbortedError);
    expect(confirmSignals[0].aborted).toBe(true);
  });

  it("aborts cleanly and skips /confirm if cancelled during temporary cache cleanup", async () => {
    const portalApi = api();
    let resolveCleanup!: () => void;
    const cleanup = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCleanup = resolve;
        })
    );
    const controller = new AbortController();
    const onPendingConfirm = jest.fn();
    const file = { ...makeFile("lab.pdf", "application/pdf"), uri: undefined, cleanup };
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200 }) as Response);

    const pending = uploadReportOnline({
      portalApi,
      appointmentId: "appt-1",
      file,
      isOnline: true,
      fetchImpl,
      signal: controller.signal,
      onPendingConfirmReportId: onPendingConfirm,
    });

    for (let i = 0; i < 10 && cleanup.mock.calls.length === 0; i += 1) {
      await Promise.resolve();
    }
    expect(cleanup).toHaveBeenCalledTimes(1);
    controller.abort();
    resolveCleanup();

    await expect(pending).rejects.toBeInstanceOf(ReportSessionAbortedError);
    expect(portalApi.confirmReportUpload).not.toHaveBeenCalled();
  });
});

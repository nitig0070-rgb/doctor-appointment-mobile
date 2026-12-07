import { Platform } from "react-native";
import { loadMobileEnv, resolveApiUrl } from "@/constants/env";
import {
  getDefaultMobileSessionManager,
  type SecureSessionManager,
} from "@/services/auth/secureSession";
import type {
  ApiErrorCode,
  ApiErrorEnvelope,
  RefreshSessionResponse,
} from "@/types/api";

const DEFAULT_TIMEOUT_MS = 12_000;
const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{8,128}$/;

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: ApiErrorCode;
  public readonly details?: Record<string, unknown>;
  public readonly requestId?: string;
  public readonly isNetworkError: boolean;
  public readonly isTimeout: boolean;

  constructor(params: {
    status: number;
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
    requestId?: string;
    isNetworkError?: boolean;
    isTimeout?: boolean;
  }) {
    super(params.message);
    this.name = "ApiClientError";
    this.status = params.status;
    this.code = params.code;
    this.details = params.details;
    this.requestId = params.requestId;
    this.isNetworkError = Boolean(params.isNetworkError);
    this.isTimeout = Boolean(params.isTimeout);
  }
}

export interface ApiRequestOptions {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  authRequired?: boolean;
  idempotencyKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface MobileApiClient {
  request<T>(options: ApiRequestOptions): Promise<T>;
  get<T>(
    path: string,
    query?: Record<string, string | number | boolean | undefined | null>,
    options?: Pick<ApiRequestOptions, "authRequired" | "timeoutMs" | "signal">
  ): Promise<T>;
  post<T>(
    path: string,
    body?: unknown,
    options?: Pick<
      ApiRequestOptions,
      "authRequired" | "idempotencyKey" | "timeoutMs" | "signal"
    >
  ): Promise<T>;
  patch<T>(
    path: string,
    body?: unknown,
    options?: Pick<
      ApiRequestOptions,
      "authRequired" | "idempotencyKey" | "timeoutMs" | "signal"
    >
  ): Promise<T>;
  delete<T>(
    path: string,
    options?: Pick<
      ApiRequestOptions,
      "authRequired" | "idempotencyKey" | "timeoutMs" | "signal"
    >
  ): Promise<T>;
}

export function generateIdempotencyKey(prefix = "mob"): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 20) || "mob";
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${cleanPrefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${cleanPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function buildUrlWithQuery(
  baseUrl: string,
  path: string,
  query?: Record<string, string | number | boolean | undefined | null>
): string {
  const full = resolveApiUrl(baseUrl, path);
  if (!query) return full;

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${full}?${qs}` : full;
}

function defaultCodeForStatus(status: number): ApiErrorCode {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 413) return "PAYLOAD_TOO_LARGE";
  if (status === 415) return "UNSUPPORTED_MEDIA_TYPE";
  if (status === 429) return "TOO_MANY_REQUESTS";
  return "INTERNAL_ERROR";
}

async function parseErrorResponse(res: Response): Promise<ApiClientError> {
  const rawText = await res.text().catch(() => "");
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as Partial<ApiErrorEnvelope>;
      if (parsed?.error && typeof parsed.error.message === "string") {
        return new ApiClientError({
          status: res.status,
          code: parsed.error.code ?? defaultCodeForStatus(res.status),
          message: parsed.error.message,
          details: parsed.error.details,
          requestId: parsed.error.requestId,
        });
      }
    } catch {
      // Ignore non-JSON error body
    }
  }
  return new ApiClientError({
    status: res.status,
    code: defaultCodeForStatus(res.status),
    message: `Request failed with HTTP ${res.status}`,
  });
}

function createExternalAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(
    typeof reason === "string" && reason.trim()
      ? reason
      : "The request was aborted."
  );
  err.name = "AbortError";
  return err;
}

function createAbortSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export function createMobileApiClient(options?: {
  apiBaseUrl?: string;
  sessionManager?: SecureSessionManager;
  fetchImpl?: typeof fetch;
}): MobileApiClient {
  const session = options?.sessionManager ?? getDefaultMobileSessionManager();
  const fetchFn =
    options?.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  const allowDevWebProxy = !options?.fetchImpl && options?.apiBaseUrl === undefined;

  const getBaseUrl = (): string => {
    const rawBaseUrl =
      options?.apiBaseUrl !== undefined
        ? loadMobileEnv({ apiBaseUrl: options.apiBaseUrl }).apiBaseUrl
        : loadMobileEnv().apiBaseUrl;
    if (
      allowDevWebProxy &&
      Platform.OS === "web" &&
      typeof __DEV__ !== "undefined" &&
      __DEV__ &&
      typeof window !== "undefined" &&
      typeof window.location?.origin === "string"
    ) {
      try {
        const apiOrigin = new URL(rawBaseUrl).origin;
        const host = window.location.hostname.toLowerCase();
        const isDevMetroOrigin =
          host === "localhost" ||
          host === "127.0.0.1" ||
          host.endsWith(".on.expo.app");
        if (isDevMetroOrigin && apiOrigin !== window.location.origin) {
          return `${window.location.origin}/__dev_api`;
        }
      } catch {
        // Fall through to validated base URL
      }
    }
    return rawBaseUrl;
  };

  session.setRefreshHandler(async (refreshToken: string) => {
    const url = buildUrlWithQuery(getBaseUrl(), "/auth/refresh");
    const timeout = createAbortSignal(DEFAULT_TIMEOUT_MS);
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ refreshToken }),
        signal: timeout.signal,
      });

      if (!res.ok) {
        throw await parseErrorResponse(res);
      }

      return (await res.json()) as RefreshSessionResponse;
    } catch (err) {
      if (err instanceof ApiClientError) throw err;
      if (timeout.didTimeout()) {
        throw new ApiClientError({
          status: 408,
          code: "TIMEOUT",
          message: "Session refresh timed out",
          isTimeout: true,
        });
      }
      throw new ApiClientError({
        status: 0,
        code: "NETWORK_ERROR",
        message: "Network connection lost during session refresh",
        isNetworkError: true,
      });
    } finally {
      timeout.cleanup();
    }
  });

  async function executeRequest<T>(
    opts: ApiRequestOptions,
    isRetryAfter401: boolean
  ): Promise<T> {
    if (opts.signal?.aborted) {
      throw createExternalAbortError(opts.signal.reason);
    }

    const authRequired = opts.authRequired !== false;
    let bearerToken: string | null = null;

    if (authRequired) {
      bearerToken = await session.getValidAccessToken();
      if (opts.signal?.aborted) {
        throw createExternalAbortError(opts.signal.reason);
      }
      if (!bearerToken) {
        throw new ApiClientError({
          status: 401,
          code: "UNAUTHORIZED",
          message: "Authentication session missing or expired",
        });
      }
    }

    if (opts.idempotencyKey !== undefined) {
      if (!IDEMPOTENCY_KEY_RE.test(opts.idempotencyKey)) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Invalid Idempotency-Key format",
        });
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
    };

    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`;
    }
    if (opts.idempotencyKey) {
      headers["Idempotency-Key"] = opts.idempotencyKey;
    }

    const url = buildUrlWithQuery(getBaseUrl(), opts.path, opts.query);
    const timeout = createAbortSignal(
      opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      opts.signal
    );

    let res: Response;
    try {
      res = await fetchFn(url, {
        method: opts.method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: timeout.signal,
      });
    } catch {
      if (timeout.didTimeout()) {
        throw new ApiClientError({
          status: 408,
          code: "TIMEOUT",
          message: "Request timed out",
          isTimeout: true,
        });
      }
      if (opts.signal?.aborted) {
        throw createExternalAbortError(opts.signal.reason);
      }
      throw new ApiClientError({
        status: 0,
        code: "NETWORK_ERROR",
        message: "Unable to reach server. Check your internet connection.",
        isNetworkError: true,
      });
    } finally {
      timeout.cleanup();
    }

    if (opts.signal?.aborted && !timeout.didTimeout()) {
      throw createExternalAbortError(opts.signal.reason);
    }

    if (res.status === 401 && authRequired && !isRetryAfter401 && bearerToken) {
      try {
        await session.refreshAfterUnauthorized(bearerToken);
        if (opts.signal?.aborted) {
          throw createExternalAbortError(opts.signal.reason);
        }
      } catch (refreshErr) {
        if (opts.signal?.aborted) {
          throw createExternalAbortError(opts.signal.reason ?? refreshErr);
        }
        throw new ApiClientError({
          status: 401,
          code: "UNAUTHORIZED",
          message: "Session expired. Please sign in again.",
        });
      }
      return executeRequest<T>(opts, true);
    }

    if (res.status === 401 && authRequired && isRetryAfter401) {
      await session.performFailClosedLogout("expired");
    }

    if (!res.ok) {
      throw await parseErrorResponse(res);
    }

    if (res.status === 204) {
      return undefined as T;
    }

    const parsed = (await res.json()) as T;
    if (opts.signal?.aborted && !timeout.didTimeout()) {
      throw createExternalAbortError(opts.signal.reason);
    }
    return parsed;
  }

  return {
    request: <T>(opts: ApiRequestOptions) => executeRequest<T>(opts, false),
    get: <T>(
      path: string,
      query?: Record<string, string | number | boolean | undefined | null>,
      reqOpts?: Pick<ApiRequestOptions, "authRequired" | "timeoutMs" | "signal">
    ) => executeRequest<T>({ method: "GET", path, query, ...reqOpts }, false),
    post: <T>(
      path: string,
      body?: unknown,
      reqOpts?: Pick<
        ApiRequestOptions,
        "authRequired" | "idempotencyKey" | "timeoutMs" | "signal"
      >
    ) => executeRequest<T>({ method: "POST", path, body, ...reqOpts }, false),
    patch: <T>(
      path: string,
      body?: unknown,
      reqOpts?: Pick<
        ApiRequestOptions,
        "authRequired" | "idempotencyKey" | "timeoutMs" | "signal"
      >
    ) => executeRequest<T>({ method: "PATCH", path, body, ...reqOpts }, false),
    delete: <T>(
      path: string,
      reqOpts?: Pick<
        ApiRequestOptions,
        "authRequired" | "idempotencyKey" | "timeoutMs" | "signal"
      >
    ) => executeRequest<T>({ method: "DELETE", path, ...reqOpts }, false),
  };
}

let defaultMobileApiClient: MobileApiClient | undefined;

export function getDefaultMobileApiClient(): MobileApiClient {
  if (!defaultMobileApiClient) {
    defaultMobileApiClient = createMobileApiClient();
  }
  return defaultMobileApiClient;
}

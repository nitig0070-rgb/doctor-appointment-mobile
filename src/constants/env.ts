export interface MobileEnvConfig {
  apiBaseUrl: string;
  wsEndpoint?: string;
}

const LOCAL_DEV_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "10.0.2.2", // Android emulator host loopback alias
]);

function isLocalDevHost(hostname: string): boolean {
  return LOCAL_DEV_HOSTS.has(hostname.toLowerCase());
}

export function normalizeApiBaseUrl(rawUrl: string | undefined): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) {
    throw new Error(
      "Missing EXPO_PUBLIC_API_BASE_URL environment variable. Configure the backend API Gateway URL."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid EXPO_PUBLIC_API_BASE_URL format.");
  }

  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLocalDevHost(parsed.hostname))
  ) {
    throw new Error(
      "EXPO_PUBLIC_API_BASE_URL must use https:// (http:// is permitted only for local development hosts)."
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      "EXPO_PUBLIC_API_BASE_URL must not contain embedded credentials."
    );
  }

  return parsed.toString().replace(/\/+$/, "");
}

export function normalizeWsEndpoint(
  rawUrl: string | undefined
): string | undefined {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid EXPO_PUBLIC_WS_ENDPOINT format.");
  }

  if (
    parsed.protocol !== "wss:" &&
    !(parsed.protocol === "ws:" && isLocalDevHost(parsed.hostname))
  ) {
    throw new Error(
      "EXPO_PUBLIC_WS_ENDPOINT must use wss:// (ws:// is permitted only for local development hosts)."
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      "EXPO_PUBLIC_WS_ENDPOINT must not contain embedded credentials."
    );
  }

  return parsed.toString().replace(/\/+$/, "");
}

export function loadMobileEnv(override?: {
  apiBaseUrl?: string;
  wsEndpoint?: string;
}): MobileEnvConfig {
  const apiBaseUrl = normalizeApiBaseUrl(
    override?.apiBaseUrl !== undefined
      ? override.apiBaseUrl
      : process.env.EXPO_PUBLIC_API_BASE_URL
  );
  const wsEndpoint = normalizeWsEndpoint(
    override?.wsEndpoint !== undefined
      ? override.wsEndpoint
      : process.env.EXPO_PUBLIC_WS_ENDPOINT
  );

  return {
    apiBaseUrl,
    ...(wsEndpoint ? { wsEndpoint } : {}),
  };
}

export function resolveApiUrl(baseUrl: string, path: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

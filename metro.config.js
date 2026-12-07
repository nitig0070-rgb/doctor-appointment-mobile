// Learn more https://docs.expo.dev/guides/customizing-metro/
const { getDefaultConfig } = require("expo/metro-config");

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(__dirname);

// Required by expo-sqlite on Web (wa-sqlite.wasm + SharedArrayBuffer COEP/COOP headers)
if (!config.resolver.assetExts.includes("wasm")) {
  config.resolver.assetExts.push("wasm");
}

function getConfiguredApiBaseUrl() {
  const raw = (process.env.EXPO_PUBLIC_API_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return parsed.toString().replace(/\/+$/, "");
    if (
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]", "10.0.2.2"].includes(parsed.hostname.toLowerCase())
    ) {
      return parsed.toString().replace(/\/+$/, "");
    }
  } catch {
    return null;
  }
  return null;
}

const DEV_PROXY_PREFIX = "/__dev_api";

config.server.enhanceMiddleware = (middleware) => {
  return (req, res, next) => {
    res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");

    if (req.url && req.url.startsWith(`${DEV_PROXY_PREFIX}/`)) {
      const targetBase = getConfiguredApiBaseUrl();
      if (!targetBase) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              code: "INTERNAL_ERROR",
              message: "EXPO_PUBLIC_API_BASE_URL is not configured or invalid.",
            },
          })
        );
        return;
      }

      const forwardPath = req.url.slice(DEV_PROXY_PREFIX.length);
      const targetUrl = `${targetBase}${forwardPath}`;
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", async () => {
        try {
          const forwardHeaders = {};
          for (const key of ["accept", "content-type", "authorization", "idempotency-key"]) {
            if (typeof req.headers[key] === "string") {
              forwardHeaders[key] = req.headers[key];
            }
          }
          const method = (req.method || "GET").toUpperCase();
          const hasBody = method !== "GET" && method !== "HEAD" && chunks.length > 0;
          const upstream = await fetch(targetUrl, {
            method,
            headers: forwardHeaders,
            body: hasBody ? Buffer.concat(chunks) : undefined,
          });
          const bodyBuf = Buffer.from(await upstream.arrayBuffer());
          res.statusCode = upstream.status;
          const ct = upstream.headers.get("content-type");
          if (ct) {
            res.setHeader("Content-Type", ct);
          }
          res.end(bodyBuf);
        } catch (err) {
          res.statusCode = 502;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                code: "NETWORK_ERROR",
                message:
                  err instanceof Error
                    ? `Dev API proxy failed: ${err.message}`
                    : "Dev API proxy failed to reach backend.",
              },
            })
          );
        }
      });
      return;
    }

    return middleware(req, res, next);
  };
};

module.exports = config;

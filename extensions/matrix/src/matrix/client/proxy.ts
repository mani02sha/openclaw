import { setGlobalDispatcher, ProxyAgent, type Dispatcher } from "undici";
import { getMatrixLogService } from "../sdk-runtime.js";

let proxyConfigured = false;

/**
 * Strip control characters from a string to prevent log injection (CWE-117).
 */
function stripControlChars(value: string): string {
  // Remove ASCII control chars (0x00-0x1F) and DEL (0x7F)
  return value.replace(/[\x00-\x1f\x7f]/g, "");
}

/**
 * Mask userinfo (user:pass@) anywhere in a string.
 * Handles both URL-style (after //) and bare forms (at string start).
 */
function maskUserInfo(input: string): string {
  // First, handle URL-style credentials (after //)
  // Pattern: // followed by non-@/whitespace chars, then @
  let result = input.replace(/\/\/([^@\s/]+)@/g, "//***@");

  // Then, handle bare credentials at string start (no scheme)
  // Only if the string doesn't start with a scheme (no :// near start)
  if (!result.includes("://") && result.includes("@")) {
    result = result.replace(/^([^@\s]+)@/, "***@");
  }

  return result;
}

/** Valid proxy URL schemes */
const VALID_PROXY_SCHEMES = new Set(["http:", "https:", "socks:", "socks4:", "socks5:"]);

/**
 * Sanitize a proxy URL for logging by removing embedded credentials
 * and stripping control characters to prevent log injection.
 * e.g., "http://user:pass@proxy:8080" -> "http://***@proxy:8080"
 *       "user:pass@proxy:8080" -> "***@proxy:8080"
 */
function sanitizeProxyUrlForLogging(proxyUrl: string): string {
  let sanitized: string;
  try {
    const url = new URL(proxyUrl);
    // Only trust URL parser for recognized proxy schemes
    // Otherwise "user:pass@host" parses as scheme="user:" path="pass@host"
    if (!VALID_PROXY_SCHEMES.has(url.protocol)) {
      sanitized = maskUserInfo(proxyUrl);
    } else if (url.username || url.password) {
      url.username = "***";
      url.password = "";
      sanitized = url.toString();
    } else {
      sanitized = url.toString();
    }
  } catch {
    // If URL parsing fails, mask credentials globally
    sanitized = maskUserInfo(proxyUrl);
  }
  return stripControlChars(sanitized);
}

/**
 * Sanitize an error message for logging to avoid credential leakage.
 */
function sanitizeErrorForLogging(err: unknown, _safeProxyUrl: string): string {
  const errMsg = err instanceof Error ? err.message : String(err);
  // Remove any embedded credentials from the error message
  const sanitized = maskUserInfo(errMsg);
  return stripControlChars(sanitized);
}

/**
 * Resolve the proxy URL from environment variables.
 * Matrix-specific MATRIX_PROXY takes precedence, followed by standard proxy vars.
 */
export function resolveMatrixProxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (
    env.MATRIX_PROXY?.trim() ||
    env.HTTPS_PROXY?.trim() ||
    env.HTTP_PROXY?.trim() ||
    env.ALL_PROXY?.trim() ||
    undefined
  );
}

/**
 * Configure undici's global dispatcher to use the proxy for all fetch requests.
 * This affects all HTTP requests made via the native fetch API, including
 * those made by matrix-bot-sdk internally.
 *
 * @returns true if proxy was configured, false if no proxy URL found
 */
export function configureMatrixProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  if (proxyConfigured) {
    return true;
  }

  const proxyUrl = resolveMatrixProxyUrl(env);
  if (!proxyUrl) {
    return false;
  }

  try {
    const proxyAgent = new ProxyAgent(proxyUrl);
    setGlobalDispatcher(proxyAgent as Dispatcher);
    proxyConfigured = true;

    const LogService = getMatrixLogService();
    // Sanitize URL to avoid logging credentials
    const safeUrl = sanitizeProxyUrlForLogging(proxyUrl);
    // Note: setGlobalDispatcher affects ALL fetch() calls in this Node.js process,
    // not just Matrix requests. This is intentional for simplicity but may route
    // other HTTP traffic through the proxy if MATRIX_PROXY/HTTPS_PROXY is set.
    LogService.info("MatrixProxy", `Configured global proxy (affects all fetch calls): ${safeUrl}`);
    return true;
  } catch (err) {
    const LogService = getMatrixLogService();
    const safeUrl = sanitizeProxyUrlForLogging(proxyUrl);
    const safeErr = sanitizeErrorForLogging(err, safeUrl);
    LogService.warn("MatrixProxy", `Failed to configure proxy (${safeUrl}): ${safeErr}`);
    return false;
  }
}

/**
 * Check if proxy is currently configured.
 */
export function isMatrixProxyConfigured(): boolean {
  return proxyConfigured;
}

/**
 * Reset proxy state for testing purposes only.
 * @internal
 */
export function resetProxyStateForTesting(): void {
  proxyConfigured = false;
}

/**
 * Exported for testing purposes only.
 * @internal
 */
export const _internal = {
  sanitizeProxyUrlForLogging,
  maskUserInfo,
};

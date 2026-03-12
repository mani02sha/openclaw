import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resolveMatrixProxyUrl, _internal } from "./proxy.js";

const { sanitizeProxyUrlForLogging, maskUserInfo } = _internal;

describe("Matrix proxy support", () => {
  describe("resolveMatrixProxyUrl", () => {
    const originalEnv = { ...process.env };

    beforeEach(() => {
      // Clear proxy vars
      delete process.env.MATRIX_PROXY;
      delete process.env.HTTPS_PROXY;
      delete process.env.HTTP_PROXY;
      delete process.env.ALL_PROXY;
    });

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it("returns undefined when no proxy env vars are set", () => {
      expect(resolveMatrixProxyUrl(process.env)).toBeUndefined();
    });

    it("prefers MATRIX_PROXY over other proxy vars", () => {
      process.env.MATRIX_PROXY = "http://matrix-proxy:8080";
      process.env.HTTPS_PROXY = "http://https-proxy:8080";
      process.env.HTTP_PROXY = "http://http-proxy:8080";
      process.env.ALL_PROXY = "http://all-proxy:8080";

      expect(resolveMatrixProxyUrl(process.env)).toBe("http://matrix-proxy:8080");
    });

    it("uses HTTPS_PROXY when MATRIX_PROXY is not set", () => {
      process.env.HTTPS_PROXY = "http://https-proxy:8080";
      process.env.HTTP_PROXY = "http://http-proxy:8080";
      process.env.ALL_PROXY = "http://all-proxy:8080";

      expect(resolveMatrixProxyUrl(process.env)).toBe("http://https-proxy:8080");
    });

    it("uses HTTP_PROXY when MATRIX_PROXY and HTTPS_PROXY are not set", () => {
      process.env.HTTP_PROXY = "http://http-proxy:8080";
      process.env.ALL_PROXY = "http://all-proxy:8080";

      expect(resolveMatrixProxyUrl(process.env)).toBe("http://http-proxy:8080");
    });

    it("uses ALL_PROXY as fallback when other proxy vars are not set", () => {
      process.env.ALL_PROXY = "http://all-proxy:8080";

      expect(resolveMatrixProxyUrl(process.env)).toBe("http://all-proxy:8080");
    });

    it("trims whitespace from proxy URLs", () => {
      process.env.MATRIX_PROXY = "  http://proxy:8080  ";

      expect(resolveMatrixProxyUrl(process.env)).toBe("http://proxy:8080");
    });

    it("treats empty string as undefined", () => {
      process.env.MATRIX_PROXY = "   ";

      expect(resolveMatrixProxyUrl(process.env)).toBeUndefined();
    });

    it("treats whitespace-only strings as undefined for all vars", () => {
      process.env.MATRIX_PROXY = "  ";
      process.env.HTTPS_PROXY = "  ";
      process.env.HTTP_PROXY = "  ";
      process.env.ALL_PROXY = "  ";

      expect(resolveMatrixProxyUrl(process.env)).toBeUndefined();
    });
  });

  describe("maskUserInfo", () => {
    it("masks credentials after // (standard URL)", () => {
      expect(maskUserInfo("http://user:pass@proxy:8080")).toBe("http://***@proxy:8080");
    });

    it("masks credentials at start of string (no scheme)", () => {
      expect(maskUserInfo("user:pass@proxy:8080")).toBe("***@proxy:8080");
    });

    it("masks user-only auth (no password)", () => {
      expect(maskUserInfo("user@proxy:8080")).toBe("***@proxy:8080");
    });

    it("preserves strings without credentials", () => {
      expect(maskUserInfo("http://proxy:8080")).toBe("http://proxy:8080");
    });

    it("masks multiple credential occurrences", () => {
      expect(maskUserInfo("user@host //admin:secret@other")).toBe("***@host //***@other");
    });
  });

  describe("sanitizeProxyUrlForLogging", () => {
    it("masks credentials in valid URLs using URL parser", () => {
      expect(sanitizeProxyUrlForLogging("http://user:pass@proxy:8080")).toBe(
        "http://***@proxy:8080/",
      );
    });

    it("masks credentials in URLs without password", () => {
      expect(sanitizeProxyUrlForLogging("http://user@proxy:8080")).toBe("http://***@proxy:8080/");
    });

    it("handles URLs without credentials", () => {
      expect(sanitizeProxyUrlForLogging("http://proxy:8080")).toBe("http://proxy:8080/");
    });

    it("masks credentials when URL parsing fails (no scheme)", () => {
      // This is the security fix: bare user:pass@host should be masked
      expect(sanitizeProxyUrlForLogging("user:pass@proxy:8080")).toBe("***@proxy:8080");
    });

    it("masks user-only auth when URL parsing fails", () => {
      expect(sanitizeProxyUrlForLogging("admin@proxy:8080")).toBe("***@proxy:8080");
    });

    it("strips control characters", () => {
      expect(sanitizeProxyUrlForLogging("http://proxy:8080\x00\x1f")).toBe("http://proxy:8080/");
    });

    it("handles complex userinfo with special characters", () => {
      // URL parser handles encoded chars
      expect(sanitizeProxyUrlForLogging("http://user%40domain:p%40ss@proxy:8080")).toBe(
        "http://***@proxy:8080/",
      );
    });
  });
});

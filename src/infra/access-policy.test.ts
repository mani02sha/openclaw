import os from "node:os";
import { beforeEach, describe, expect, it } from "vitest";
import type { AccessPolicyConfig } from "../config/types.tools.js";
import {
  _resetAutoExpandedWarnedForTest,
  checkAccessPolicy,
  findBestRule,
  validateAccessPolicyConfig,
} from "./access-policy.js";

// Use os.homedir() directly — consistent with how access-policy expands ~.
// Do NOT use expandHomePrefix() here: OPENCLAW_HOME in the test environment
// would redirect ~ to the OpenClaw config dir, which is not what ~ means
// in filesystem permission patterns.
const HOME = os.homedir();

// ---------------------------------------------------------------------------
// validateAccessPolicyConfig
// ---------------------------------------------------------------------------

describe("validateAccessPolicyConfig", () => {
  beforeEach(() => {
    _resetAutoExpandedWarnedForTest();
  });

  it("returns no errors for a valid config", () => {
    expect(
      validateAccessPolicyConfig({
        rules: { "/**": "r--", [`${HOME}/**`]: "rwx" },
        deny: [`${HOME}/.ssh/**`],
        default: "---",
      }),
    ).toEqual([]);
  });

  it("returns no errors for an empty config", () => {
    expect(validateAccessPolicyConfig({})).toEqual([]);
  });

  it("rejects invalid default perm string — too short", () => {
    const errs = validateAccessPolicyConfig({ default: "rw" });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/default/);
  });

  it("rejects invalid default perm string — too long", () => {
    const errs = validateAccessPolicyConfig({ default: "rwxr" });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/default/);
  });

  it("rejects invalid default perm string — wrong chars", () => {
    const errs = validateAccessPolicyConfig({ default: "rq-" });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/default/);
  });

  it("rejects invalid rule perm value", () => {
    const errs = validateAccessPolicyConfig({ rules: { "/**": "rx" } });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/rules/);
  });

  it("rejects rule perm value with wrong char in w position", () => {
    const errs = validateAccessPolicyConfig({ rules: { "/**": "r1x" } });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/rules/);
  });

  it("reports multiple errors when both default and a rule are invalid", () => {
    const errs = validateAccessPolicyConfig({
      default: "bad",
      rules: { "/**": "xyz" },
    });
    expect(errs.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects empty deny entry", () => {
    const errs = validateAccessPolicyConfig({ deny: [""] });
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/deny/);
  });

  it("accepts valid 'rwx' and '---' perm strings", () => {
    expect(validateAccessPolicyConfig({ default: "rwx" })).toEqual([]);
    expect(validateAccessPolicyConfig({ default: "---" })).toEqual([]);
    expect(validateAccessPolicyConfig({ default: "r-x" })).toEqual([]);
  });

  it("auto-expands a bare path that points to a real directory", () => {
    // os.tmpdir() is guaranteed to exist and be a directory on every platform.
    const dir = os.tmpdir();
    const config = { rules: { [dir]: "r--" as const } };
    const errs = validateAccessPolicyConfig(config);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/auto-expanded/);
    // Rule should be rewritten in place with /** suffix.
    expect(config.rules[`${dir}/**`]).toBe("r--");
    expect(config.rules[dir]).toBeUndefined();
  });

  it("auto-expands when a ~ path expands to a real directory", () => {
    // "~" expands to os.homedir() which always exists and is a directory.
    const config = { rules: { "~": "r--" as const } };
    const errs = validateAccessPolicyConfig(config);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/auto-expanded/);
    // Rule key should be rewritten with /** suffix.
    expect(config.rules["~/**"]).toBe("r--");
    expect(config.rules["~"]).toBeUndefined();
  });

  it("emits the diagnostic only once per process for the same pattern", () => {
    const dir = os.tmpdir();
    // First call — should warn.
    const first = validateAccessPolicyConfig({ rules: { [dir]: "r--" as const } });
    expect(first).toHaveLength(1);
    // Second call with the same bare pattern — already warned, silent.
    const second = validateAccessPolicyConfig({ rules: { [dir]: "r--" as const } });
    expect(second).toHaveLength(0);
  });

  it("does not warn for glob patterns or trailing-/ rules", () => {
    const dir = os.tmpdir();
    expect(validateAccessPolicyConfig({ rules: { [`${dir}/**`]: "r--" } })).toEqual([]);
    expect(validateAccessPolicyConfig({ rules: { [`${dir}/`]: "r--" } })).toEqual([]);
    expect(validateAccessPolicyConfig({ rules: { "/tmp/**": "rwx" } })).toEqual([]);
  });

  it("does not warn for bare file paths (stat confirms it is a file)", () => {
    // process.execPath is the running node/bun binary — always a real file, never a dir.
    expect(validateAccessPolicyConfig({ rules: { [process.execPath]: "r--" } })).toEqual([]);
  });

  it("does not warn for paths that do not exist (ENOENT silently ignored)", () => {
    expect(
      validateAccessPolicyConfig({
        rules: { "/nonexistent/path/that/cannot/exist-xyzzy": "r--" },
      }),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Trailing slash shorthand
// ---------------------------------------------------------------------------

describe("checkAccessPolicy — trailing slash shorthand", () => {
  it('"/tmp/" is equivalent to "/tmp/**"', () => {
    const config: AccessPolicyConfig = { rules: { "/tmp/": "rwx" }, default: "---" };
    expect(checkAccessPolicy("/tmp/foo.txt", "write", config)).toBe("allow");
    expect(checkAccessPolicy("/tmp/a/b/c", "write", config)).toBe("allow");
  });

  it('"~/" is equivalent to "~/**"', () => {
    const config: AccessPolicyConfig = { rules: { "~/": "rw-" }, default: "---" };
    expect(checkAccessPolicy(`${HOME}/foo.txt`, "read", config)).toBe("allow");
    expect(checkAccessPolicy(`${HOME}/foo.txt`, "write", config)).toBe("allow");
    expect(checkAccessPolicy(`${HOME}/foo.txt`, "exec", config)).toBe("deny");
  });

  it("trailing slash in deny list blocks subtree", () => {
    const config: AccessPolicyConfig = {
      rules: { "/**": "rwx" },
      deny: [`${HOME}/.ssh/`],
    };
    expect(checkAccessPolicy(`${HOME}/.ssh/id_rsa`, "read", config)).toBe("deny");
  });

  it("trailing slash and /** produce identical results", () => {
    const withSlash: AccessPolicyConfig = { rules: { "/tmp/": "rwx" }, default: "---" };
    const withGlob: AccessPolicyConfig = { rules: { "/tmp/**": "rwx" }, default: "---" };
    const paths = ["/tmp/a", "/tmp/a/b", "/tmp/a/b/c.txt"];
    for (const p of paths) {
      expect(checkAccessPolicy(p, "write", withSlash)).toBe(
        checkAccessPolicy(p, "write", withGlob),
      );
    }
  });

  it("trailing slash rule covers the directory itself (mkdir check)", () => {
    // Rule "~/.openclaw/heartbeat/" should allow write on the bare directory
    // path ~/.openclaw/heartbeat (no trailing component), not just its contents.
    const config: AccessPolicyConfig = {
      rules: { "/**": "r--", [`${HOME}/.openclaw/heartbeat/`]: "rw-" },
      default: "---",
    };
    expect(checkAccessPolicy(`${HOME}/.openclaw/heartbeat`, "write", config)).toBe("allow");
    expect(checkAccessPolicy(`${HOME}/.openclaw/heartbeat/test.txt`, "write", config)).toBe(
      "allow",
    );
  });

  it("trailing slash in deny list blocks the directory itself", () => {
    const config: AccessPolicyConfig = {
      rules: { "/**": "rwx" },
      deny: [`${HOME}/.ssh/`],
    };
    // Both the directory and its contents should be denied.
    expect(checkAccessPolicy(`${HOME}/.ssh`, "read", config)).toBe("deny");
    expect(checkAccessPolicy(`${HOME}/.ssh/id_rsa`, "read", config)).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// normalizePlatformPath (macOS alias transparency)
// ---------------------------------------------------------------------------

describe("checkAccessPolicy — macOS /private alias normalization", () => {
  const config: AccessPolicyConfig = {
    rules: {
      "/tmp/**": "rwx",
      "/var/**": "r--",
      "/etc/**": "r--",
    },
    default: "---",
  };

  it("/private/tmp path is treated as /tmp — write allowed", () => {
    expect(checkAccessPolicy("/private/tmp/foo.txt", "write", config)).toBe("allow");
  });

  it("/private/var path is treated as /var — write denied (r-- only)", () => {
    expect(checkAccessPolicy("/private/var/log/system.log", "write", config)).toBe("deny");
  });

  it("/private/etc path is treated as /etc — read allowed", () => {
    expect(checkAccessPolicy("/private/etc/hosts", "read", config)).toBe("allow");
  });

  it("/tmp path still works directly", () => {
    expect(checkAccessPolicy("/tmp/foo.txt", "write", config)).toBe("allow");
  });

  it("deny list entry /tmp/** also blocks /private/tmp/**", () => {
    const denyConfig: AccessPolicyConfig = {
      deny: ["/tmp/**"],
      rules: { "/**": "rwx" },
    };
    expect(checkAccessPolicy("/private/tmp/evil.sh", "exec", denyConfig)).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// findBestRule
// ---------------------------------------------------------------------------

describe("findBestRule", () => {
  it("returns null when rules is empty", () => {
    expect(findBestRule("/foo/bar", {})).toBeNull();
  });

  it("returns matching rule", () => {
    expect(findBestRule("/foo/bar", { "/foo/**": "r--" })).toBe("r--");
  });

  it("prefers longer (more specific) pattern over shorter", () => {
    const rules = {
      "/**": "r--",
      "/foo/**": "rw-",
      "/foo/bar/**": "rwx",
    };
    expect(findBestRule("/foo/bar/baz.txt", rules)).toBe("rwx");
    expect(findBestRule("/foo/other.txt", rules)).toBe("rw-");
    expect(findBestRule("/etc/passwd", rules)).toBe("r--");
  });

  it("expands ~ in patterns", () => {
    const rules = { "~/**": "rw-" };
    expect(findBestRule(`${HOME}/workspace/foo.py`, rules)).toBe("rw-");
  });

  it("returns null when no pattern matches", () => {
    const rules = { "/foo/**": "rw-" };
    expect(findBestRule("/bar/baz", rules)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// checkAccessPolicy — deny list
// ---------------------------------------------------------------------------

describe("checkAccessPolicy — deny list", () => {
  it("deny always blocks, even when a rule would allow", () => {
    const config: AccessPolicyConfig = {
      rules: { "/**": "rwx" },
      deny: [`${HOME}/.ssh/**`],
      default: "rwx",
    };
    expect(checkAccessPolicy(`${HOME}/.ssh/id_rsa`, "read", config)).toBe("deny");
    expect(checkAccessPolicy(`${HOME}/.ssh/id_rsa`, "write", config)).toBe("deny");
    expect(checkAccessPolicy(`${HOME}/.ssh/id_rsa`, "exec", config)).toBe("deny");
  });

  it("deny does not affect paths outside the deny glob", () => {
    const config: AccessPolicyConfig = {
      rules: { "/**": "rwx" },
      deny: [`${HOME}/.ssh/**`],
    };
    expect(checkAccessPolicy(`${HOME}/workspace/foo.py`, "read", config)).toBe("allow");
  });

  it("multiple deny entries — first match blocks", () => {
    const config: AccessPolicyConfig = {
      rules: { "/**": "rwx" },
      deny: [`${HOME}/.ssh/**`, `${HOME}/.gnupg/**`],
    };
    expect(checkAccessPolicy(`${HOME}/.gnupg/secring.gpg`, "read", config)).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// checkAccessPolicy — rules
// ---------------------------------------------------------------------------

describe("checkAccessPolicy — rules", () => {
  it("allows read when r bit is set", () => {
    const config: AccessPolicyConfig = { rules: { "/**": "r--" } };
    expect(checkAccessPolicy("/etc/passwd", "read", config)).toBe("allow");
  });

  it("denies write when w bit is absent", () => {
    const config: AccessPolicyConfig = { rules: { "/**": "r--" } };
    expect(checkAccessPolicy("/etc/passwd", "write", config)).toBe("deny");
  });

  it("denies exec when x bit is absent", () => {
    const config: AccessPolicyConfig = { rules: { "/usr/bin/**": "r--" } };
    expect(checkAccessPolicy("/usr/bin/grep", "exec", config)).toBe("deny");
  });

  it("allows exec when x bit is set", () => {
    const config: AccessPolicyConfig = { rules: { "/usr/bin/**": "r-x" } };
    expect(checkAccessPolicy("/usr/bin/grep", "exec", config)).toBe("allow");
  });

  it("longer rule overrides shorter for the same path", () => {
    const config: AccessPolicyConfig = {
      rules: {
        "/**": "r--",
        [`${HOME}/**`]: "rwx",
      },
    };
    // Home subpath → rwx wins
    expect(checkAccessPolicy(`${HOME}/workspace/foo`, "write", config)).toBe("allow");
    // Outside home → r-- applies
    expect(checkAccessPolicy("/etc/passwd", "write", config)).toBe("deny");
  });

  it("specific sub-path rule can restrict a broader allow", () => {
    const config: AccessPolicyConfig = {
      rules: {
        [`${HOME}/**`]: "rwx",
        [`${HOME}/.config/**`]: "r--",
      },
    };
    expect(checkAccessPolicy(`${HOME}/workspace/foo`, "write", config)).toBe("allow");
    expect(checkAccessPolicy(`${HOME}/.config/sensitive`, "write", config)).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// checkAccessPolicy — default
// ---------------------------------------------------------------------------

describe("checkAccessPolicy — default", () => {
  it("uses default when no rule matches", () => {
    const config: AccessPolicyConfig = {
      rules: { [`${HOME}/**`]: "rwx" },
      default: "r--",
    };
    expect(checkAccessPolicy("/etc/passwd", "read", config)).toBe("allow");
    expect(checkAccessPolicy("/etc/passwd", "write", config)).toBe("deny");
  });

  it("absent default is treated as --- (deny all)", () => {
    const config: AccessPolicyConfig = {
      rules: { [`${HOME}/**`]: "rwx" },
    };
    expect(checkAccessPolicy("/etc/passwd", "read", config)).toBe("deny");
  });

  it("default --- denies all ops on unmatched paths", () => {
    const config: AccessPolicyConfig = {
      rules: { [`${HOME}/workspace/**`]: "rw-" },
      default: "---",
    };
    expect(checkAccessPolicy("/tmp/foo", "read", config)).toBe("deny");
    expect(checkAccessPolicy("/tmp/foo", "write", config)).toBe("deny");
    expect(checkAccessPolicy("/tmp/foo", "exec", config)).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// checkAccessPolicy — precedence integration
// ---------------------------------------------------------------------------

describe("checkAccessPolicy — precedence integration", () => {
  it("deny beats rules beats default — all three in play", () => {
    const config: AccessPolicyConfig = {
      rules: {
        "/**": "r--",
        [`${HOME}/**`]: "rwx",
      },
      deny: [`${HOME}/.ssh/**`],
      default: "---",
    };
    // Rule allows home paths
    expect(checkAccessPolicy(`${HOME}/workspace/foo`, "write", config)).toBe("allow");
    // Deny beats the home rule
    expect(checkAccessPolicy(`${HOME}/.ssh/id_rsa`, "read", config)).toBe("deny");
    // Outer rule applies outside home
    expect(checkAccessPolicy("/etc/hosts", "read", config)).toBe("allow");
    expect(checkAccessPolicy("/etc/hosts", "write", config)).toBe("deny");
    // Nothing matches /proc → default ---
    expect(checkAccessPolicy("/proc/self/mem", "read", config)).toBe("allow"); // matches /**
  });

  it("empty config denies everything (no rules, no default)", () => {
    const config: AccessPolicyConfig = {};
    expect(checkAccessPolicy("/anything", "read", config)).toBe("deny");
    expect(checkAccessPolicy("/anything", "write", config)).toBe("deny");
  });
});

// ---------------------------------------------------------------------------
// Symlink attack scenarios — resolved-path policy checks
//
// macOS Seatbelt (and the bwrap layer) evaluate the *resolved* real path at
// the syscall level, not the symlink path. checkAccessPolicy is called with
// the already-resolved path. These tests document the expected behavior when
// a symlink in an allowed directory points to a denied or restricted target.
// ---------------------------------------------------------------------------

describe("checkAccessPolicy — symlink resolved-path scenarios", () => {
  it("denies read on resolved symlink target that falls under deny list", () => {
    // ~/workspace/link → ~/.ssh/id_rsa (symlink in allowed dir to denied file)
    // Caller passes the resolved path; deny wins.
    const config: AccessPolicyConfig = {
      rules: { [`${HOME}/workspace/**`]: "rw-" },
      deny: [`${HOME}/.ssh/**`],
      default: "---",
    };
    expect(checkAccessPolicy(`${HOME}/.ssh/id_rsa`, "read", config, HOME)).toBe("deny");
  });

  it("denies write on resolved symlink target covered by restrictive rule", () => {
    // ~/workspace/link → ~/workspace/secret/file
    // workspace is rw-, but the secret subdir is r--. Resolved path hits r--.
    const config: AccessPolicyConfig = {
      rules: {
        [`${HOME}/workspace/**`]: "rw-",
        [`${HOME}/workspace/secret/**`]: "r--",
      },
      default: "---",
    };
    expect(checkAccessPolicy(`${HOME}/workspace/secret/file.txt`, "write", config, HOME)).toBe(
      "deny",
    );
    // Read is still allowed via the r-- rule.
    expect(checkAccessPolicy(`${HOME}/workspace/secret/file.txt`, "read", config, HOME)).toBe(
      "allow",
    );
  });

  it("symlink source path in allowed dir would be allowed; resolved denied target is denied", () => {
    // This illustrates that the policy must be checked on the resolved path.
    // The symlink path itself looks allowed; the real target does not.
    const config: AccessPolicyConfig = {
      rules: { [`${HOME}/workspace/**`]: "rw-" },
      deny: [`${HOME}/.aws/**`],
      default: "---",
    };
    // Source path (the symlink) — allowed
    expect(checkAccessPolicy(`${HOME}/workspace/creds`, "read", config, HOME)).toBe("allow");
    // Real target — denied
    expect(checkAccessPolicy(`${HOME}/.aws/credentials`, "read", config, HOME)).toBe("deny");
  });
});

import fs from "node:fs";
import os from "node:os";
import type { AccessPolicyConfig, PermStr } from "../config/types.tools.js";
import { matchesExecAllowlistPattern } from "./exec-allowlist-pattern.js";

export type FsOp = "read" | "write" | "exec";

const PERM_STR_RE = /^[r-][w-][x-]$/;

// Track patterns already auto-expanded so the diagnostic fires once per process,
// not once per agent turn (the policy file is re-read fresh on every turn).
const _autoExpandedWarned = new Set<string>();

/** Reset the one-time auto-expand warning set. Only for use in tests. */
export function _resetAutoExpandedWarnedForTest(): void {
  _autoExpandedWarned.clear();
}

/**
 * Validates and normalizes an AccessPolicyConfig for well-formedness.
 * Returns an array of human-readable diagnostic strings; empty = valid.
 * May mutate config.rules in place (e.g. auto-expanding bare directory paths).
 */
export function validateAccessPolicyConfig(config: AccessPolicyConfig): string[] {
  const errors: string[] = [];

  if (config.default !== undefined && !PERM_STR_RE.test(config.default)) {
    errors.push(
      `access-policy.default "${config.default}" is invalid: must be exactly 3 chars (e.g. "rwx", "r--", "---")`,
    );
  }

  if (config.rules) {
    for (const [pattern, perm] of Object.entries(config.rules)) {
      if (!pattern) {
        errors.push("access-policy.rules: rule key must be a non-empty glob pattern");
      }
      if (!PERM_STR_RE.test(perm)) {
        errors.push(
          `access-policy.rules["${pattern}"] "${perm}" is invalid: must be exactly 3 chars (e.g. "rwx", "r--", "---")`,
        );
      }
      // If a bare path (no glob metacharacters, no trailing /) points to a real
      // directory it would match only the directory entry itself, not its
      // contents. Auto-expand to "/**" and notify — the fix is unambiguous.
      // Any stat failure means the agent faces the same error (ENOENT/EACCES),
      // so the rule is a no-op and no action is needed.
      if (pattern && !pattern.endsWith("/") && !/[*?[]/.test(pattern)) {
        const expanded = pattern.startsWith("~")
          ? pattern.replace(/^~(?=$|\/)/, os.homedir())
          : pattern;
        try {
          if (fs.statSync(expanded).isDirectory()) {
            const fixed = `${pattern}/**`;
            config.rules[fixed] = perm;
            delete config.rules[pattern];
            if (!_autoExpandedWarned.has(pattern)) {
              _autoExpandedWarned.add(pattern);
              errors.push(
                `access-policy.rules["${pattern}"] is a directory — rule auto-expanded to "${fixed}" so it covers all contents.`,
              );
            }
          }
        } catch {
          // Path inaccessible or missing — no action needed.
        }
      }
    }
  }

  if (config.deny) {
    for (let i = 0; i < config.deny.length; i++) {
      if (!config.deny[i]) {
        errors.push(`access-policy.deny[${i}] must be a non-empty glob pattern`);
      }
    }
  }

  return errors;
}

/**
 * Normalize and expand a config pattern before matching:
 *   - Trailing "/" is shorthand for "/**" (everything under this directory).
 *     e.g. "/tmp/" → "/tmp/**", "~/" → "~/**"
 *   - Leading "~" is expanded to the OS home directory.
 *
 * We intentionally use os.homedir() rather than expandHomePrefix() so that
 * OPENCLAW_HOME does not redirect ~ to the OpenClaw config directory.
 */
function expandPattern(pattern: string, homeDir: string): string {
  // Trailing / shorthand: "/tmp/" → "/tmp/**"
  const normalized = pattern.endsWith("/") ? pattern + "**" : pattern;
  if (!normalized.startsWith("~")) {
    return normalized;
  }
  return normalized.replace(/^~(?=$|[/\\])/, homeDir);
}

/**
 * macOS maps several traditional Unix root directories to /private/* via symlinks.
 * Kernel-level enforcement (seatbelt) sees the real /private/* paths, but users
 * naturally write /tmp, /var, /etc in their config.
 *
 * We normalize the target path to its "friendly" alias before matching so that
 * /private/tmp/foo is treated as /tmp/foo everywhere — no need to write both.
 *
 * Only applied on darwin; on other platforms the map is empty (no-op).
 */
const MACOS_PRIVATE_ALIASES: ReadonlyArray<[real: string, alias: string]> =
  process.platform === "darwin"
    ? [
        ["/private/tmp", "/tmp"],
        ["/private/var", "/var"],
        ["/private/etc", "/etc"],
      ]
    : [];

function normalizePlatformPath(p: string): string {
  for (const [real, alias] of MACOS_PRIVATE_ALIASES) {
    if (p === real) {
      return alias;
    }
    if (p.startsWith(real + "/")) {
      return alias + p.slice(real.length);
    }
  }
  return p;
}

// Maps operation to its index in the rwx permission string.
const OP_INDEX: Record<FsOp, number> = {
  read: 0,
  write: 1,
  exec: 2,
};

/**
 * Returns true if the given permission string grants the requested operation.
 * An absent or malformed string is treated as "---" (deny all).
 */
function permAllows(perm: PermStr | undefined, op: FsOp): boolean {
  if (!perm) {
    return false;
  }
  const idx = OP_INDEX[op];
  const ch = perm[idx];
  return ch !== "-" && ch !== undefined;
}

/**
 * Finds the most specific matching rule for targetPath using longest-glob-wins.
 * Returns the permission string for that rule, or null if nothing matches.
 */
export function findBestRule(
  targetPath: string,
  rules: Record<string, PermStr>,
  homeDir: string = os.homedir(),
): PermStr | null {
  let bestPerm: PermStr | null = null;
  let bestLen = -1;

  for (const [pattern, perm] of Object.entries(rules)) {
    const expanded = expandPattern(pattern, homeDir);
    if (matchesExecAllowlistPattern(expanded, targetPath)) {
      // Longer pattern = more specific.
      if (pattern.length > bestLen) {
        bestLen = pattern.length;
        bestPerm = perm;
      }
    }
  }

  return bestPerm;
}

/**
 * Checks whether a given operation on targetPath is permitted by the config.
 *
 * Precedence:
 *   1. deny[] — any matching glob always blocks, no override.
 *   2. rules  — longest matching glob wins; check the relevant bit.
 *   3. default — catch-all (treated as "---" when absent).
 */
export function checkAccessPolicy(
  targetPath: string,
  op: FsOp,
  config: AccessPolicyConfig,
  homeDir: string = os.homedir(),
): "allow" | "deny" {
  // Expand leading ~ in targetPath so callers don't have to pre-expand tilde paths.
  const expandedTarget = targetPath.startsWith("~")
    ? targetPath.replace(/^~(?=$|\/)/, homeDir)
    : targetPath;
  // Normalize /private/tmp → /tmp etc. so macOS symlink aliases are transparent.
  const normalizedPath = normalizePlatformPath(expandedTarget);
  // For directory-level checks (e.g. mkdir), also try path + "/" so that a
  // trailing-/ rule ("~/.openclaw/heartbeat/" → "/**") covers the directory
  // itself and not only its descendants.
  const normalizedPathDir = normalizedPath + "/";

  function matchesPattern(expanded: string): boolean {
    return (
      matchesExecAllowlistPattern(expanded, normalizedPath) ||
      matchesExecAllowlistPattern(expanded, normalizedPathDir)
    );
  }

  // 1. deny list always wins.
  for (const pattern of config.deny ?? []) {
    const expanded = expandPattern(pattern, homeDir);
    if (matchesPattern(expanded)) {
      return "deny";
    }
  }

  // 2. rules — longest match wins (check both path and path + "/" variants).
  let bestPerm: PermStr | null = null;
  let bestLen = -1;
  for (const [pattern, perm] of Object.entries(config.rules ?? {})) {
    const expanded = expandPattern(pattern, homeDir);
    if (matchesPattern(expanded) && pattern.length > bestLen) {
      bestLen = pattern.length;
      bestPerm = perm;
    }
  }
  if (bestPerm !== null) {
    return permAllows(bestPerm, op) ? "allow" : "deny";
  }

  // 3. default catch-all (absent = "---" = deny all).
  return permAllows(config.default, op) ? "allow" : "deny";
}

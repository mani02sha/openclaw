import os from "node:os";
import type { AccessPolicyConfig, PermStr } from "../config/types.tools.js";

/**
 * Seatbelt (SBPL) profile generator for macOS sandbox-exec.
 *
 * Translates tools.fs.permissions into a Seatbelt profile so that exec commands
 * run under OS-level path enforcement — catching variable-expanded paths like
 * `cat $HOME/.ssh/id_rsa` that config-level heuristics cannot intercept.
 *
 * Precedence in generated profiles (matches AccessPolicyConfig semantics):
 *   1. deny[] entries — placed last, always override rules.
 *   2. rules — sorted shortest-to-longest so more specific rules overwrite broader ones.
 *   3. System baseline — allows the process to load libraries and basic OS resources.
 *   4. default — sets the base allow/deny for everything else.
 */

// SBPL operation names for each permission bit.
const SEATBELT_READ_OPS = "file-read*";
const SEATBELT_WRITE_OPS = "file-write*";
const SEATBELT_EXEC_OPS = "process-exec*";

// System paths every process needs to function (dynamic linker, stdlib, etc.).
// These are allowed for file-read* regardless of user rules so wrapped commands
// don't break when default is "---".
const SYSTEM_BASELINE_READ_PATHS = [
  "/usr/lib",
  "/usr/share",
  "/System/Library",
  "/Library/Frameworks",
  "/private/var/db/timezone",
  "/dev/null",
  "/dev/random",
  "/dev/urandom",
  "/dev/fd",
] as const;

const SYSTEM_BASELINE_EXEC_PATHS = [
  "/bin",
  "/usr/bin",
  "/usr/libexec",
  "/System/Library/Frameworks",
] as const;

function escapeSubpath(p: string): string {
  // SBPL strings use double-quote delimiters; escape embedded quotes and backslashes.
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function sbplSubpath(p: string): string {
  return `(subpath "${escapeSubpath(p)}")`;
}

function sbplLiteral(p: string): string {
  return `(literal "${escapeSubpath(p)}")`;
}

/**
 * Resolve a path pattern to a concrete path for SBPL.
 * Glob wildcards (**) are stripped to their longest non-wildcard prefix
 * since SBPL uses subpath/literal matchers, not globs.
 * e.g. "/Users/kaveri/**" → subpath("/Users/kaveri")
 *      "/usr/bin/grep"    → literal("/usr/bin/grep")
 */
// macOS /private/* aliases — when a pattern covers /tmp, /var, or /etc we must
// also emit the /private/* form so seatbelt (which sees real paths) matches.
const SBPL_ALIAS_PAIRS: ReadonlyArray<[alias: string, real: string]> = [
  ["/tmp", "/private/tmp"],
  ["/var", "/private/var"],
  ["/etc", "/private/etc"],
];

/**
 * Expand a pattern to include the /private/* equivalent if it starts with a
 * known macOS alias. Returns [original, ...extras] — the extra entries are
 * emitted as additional SBPL rules alongside the original.
 */
function expandSbplAliases(pattern: string): string[] {
  for (const [alias, real] of SBPL_ALIAS_PAIRS) {
    if (pattern === alias) {
      return [pattern, real];
    }
    if (pattern.startsWith(alias + "/")) {
      return [pattern, real + pattern.slice(alias.length)];
    }
  }
  return [pattern];
}

function patternToSbplMatcher(pattern: string, homeDir: string): string {
  // Trailing / shorthand: "/tmp/" → "/tmp/**"
  const withExpanded = pattern.endsWith("/") ? pattern + "**" : pattern;
  const expanded = withExpanded.startsWith("~")
    ? withExpanded.replace(/^~(?=$|[/\\])/, homeDir)
    : withExpanded;

  // Strip trailing wildcard segments to get the longest concrete prefix.
  const withoutWild = expanded.replace(/[/\\]?\*.*$/, "");
  const base = withoutWild || "/";

  // If the original pattern had wildcards, use subpath (recursive match).
  // Otherwise use literal (exact match).
  if (/[*?]/.test(expanded)) {
    return sbplSubpath(base);
  }
  return sbplLiteral(base);
}

function permToOps(perm: PermStr): string[] {
  const ops: string[] = [];
  if (perm[0] === "r") {
    ops.push(SEATBELT_READ_OPS);
  }
  if (perm[1] === "w") {
    ops.push(SEATBELT_WRITE_OPS);
  }
  if (perm[2] === "x") {
    ops.push(SEATBELT_EXEC_OPS);
  }
  return ops;
}

function deniedOps(perm: PermStr): string[] {
  const ops: string[] = [];
  if (perm[0] !== "r") {
    ops.push(SEATBELT_READ_OPS);
  }
  if (perm[1] !== "w") {
    ops.push(SEATBELT_WRITE_OPS);
  }
  if (perm[2] !== "x") {
    ops.push(SEATBELT_EXEC_OPS);
  }
  return ops;
}

/**
 * Generate a Seatbelt (SBPL) profile string from an AccessPolicyConfig.
 *
 * @param config  The fs permissions config.
 * @param homeDir The OS home directory (os.homedir()) used to expand ~.
 */
export function generateSeatbeltProfile(
  config: AccessPolicyConfig,
  homeDir: string = os.homedir(),
): string {
  const lines: string[] = [];

  lines.push("(version 1)");
  lines.push("");

  // Determine base stance from default permission.
  const defaultPerm = config.default ?? "---";
  const defaultAllowsAnything =
    defaultPerm[0] === "r" || defaultPerm[1] === "w" || defaultPerm[2] === "x";

  if (defaultAllowsAnything) {
    // Permissive base: allow everything, then restrict.
    lines.push("(allow default)");
    // Deny operations not in the default perm string.
    for (const op of deniedOps(defaultPerm)) {
      lines.push(`(deny ${op} (subpath "/"))`);
    }
  } else {
    // Restrictive base: deny everything, then allow selectively.
    lines.push("(deny default)");
    // System baseline reads — process must be able to load stdlib/frameworks.
    lines.push("");
    lines.push("; System baseline — required for process startup and stdlib loading");
    for (const p of SYSTEM_BASELINE_READ_PATHS) {
      lines.push(`(allow ${SEATBELT_READ_OPS} ${sbplSubpath(p)})`);
    }
    for (const p of SYSTEM_BASELINE_EXEC_PATHS) {
      lines.push(`(allow ${SEATBELT_EXEC_OPS} ${sbplSubpath(p)})`);
    }
    // Allow reading the process's own executable and temp dirs.
    lines.push(`(allow ${SEATBELT_READ_OPS} (subpath "/private/tmp"))`);
    lines.push(`(allow file-write* (subpath "/private/tmp"))`);
    lines.push(`(allow process-fork)`);
    lines.push(`(allow signal)`);
    lines.push(`(allow mach*)`);
    lines.push(`(allow ipc*)`);
    lines.push(`(allow sysctl*)`);
    lines.push(`(allow network*)`);
  }

  // Collect rules sorted shortest-to-longest so more specific rules win.
  const ruleEntries = Object.entries(config.rules ?? {}).toSorted(
    ([a], [b]) => a.length - b.length,
  );

  if (ruleEntries.length > 0) {
    lines.push("");
    lines.push("; User-defined path rules (shortest → longest; more specific wins)");
    for (const [pattern, perm] of ruleEntries) {
      for (const expanded of expandSbplAliases(pattern)) {
        const matcher = patternToSbplMatcher(expanded, homeDir);
        // First allow the permitted ops, then deny the rest for this path.
        for (const op of permToOps(perm)) {
          lines.push(`(allow ${op} ${matcher})`);
        }
        for (const op of deniedOps(perm)) {
          lines.push(`(deny ${op} ${matcher})`);
        }
      }
    }
  }

  // deny[] entries — always last, always win over rules.
  if ((config.deny ?? []).length > 0) {
    lines.push("");
    lines.push("; Deny list — highest precedence, no override");
    for (const pattern of config.deny ?? []) {
      for (const expanded of expandSbplAliases(pattern)) {
        const matcher = patternToSbplMatcher(expanded, homeDir);
        lines.push(`(deny ${SEATBELT_READ_OPS} ${matcher})`);
        lines.push(`(deny ${SEATBELT_WRITE_OPS} ${matcher})`);
        lines.push(`(deny ${SEATBELT_EXEC_OPS} ${matcher})`);
      }
    }
  }

  return lines.join("\n");
}

/**
 * Wrap a shell command string with sandbox-exec using the given profile.
 * Returns the wrapped command ready to pass as execCommand to runExecProcess.
 */
export function wrapCommandWithSeatbelt(command: string, profile: string): string {
  // Pass profile via -p flag (inline string). Single-quote the profile to
  // prevent shell interpretation, escaping any single quotes within it.
  const escapedProfile = profile.replace(/'/g, "'\\''");
  return `sandbox-exec -p '${escapedProfile}' /bin/sh -c ${shellEscape(command)}`;
}

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import type { AccessPolicyConfig, PermStr } from "../config/types.tools.js";

const execFileAsync = promisify(execFile);

/**
 * bwrap (bubblewrap) profile generator for Linux.
 *
 * Translates tools.fs.permissions into a mount-namespace spec so that exec
 * commands see only the filesystem view defined by the policy. Denied paths
 * are overlaid with an empty tmpfs — they appear to exist but contain nothing,
 * preventing reads of sensitive files even when paths are expressed via
 * variable expansion (cat $HOME/.ssh/id_rsa, etc.).
 *
 * Note: bwrap is not installed by default on all distributions. Use
 * isBwrapAvailable() to check before calling generateBwrapArgs().
 */

// Standard system paths to bind read-only so wrapped commands can run.
// These are read-only unless the user's rules grant write access.
const SYSTEM_RO_BIND_PATHS = ["/usr", "/bin", "/lib", "/lib64", "/sbin", "/etc", "/opt"] as const;

let bwrapAvailableCache: boolean | undefined;

/**
 * Returns true if bwrap is installed and executable on this system.
 * Result is cached after the first call.
 */
export async function isBwrapAvailable(): Promise<boolean> {
  if (bwrapAvailableCache !== undefined) {
    return bwrapAvailableCache;
  }
  try {
    await execFileAsync("bwrap", ["--version"]);
    bwrapAvailableCache = true;
  } catch {
    bwrapAvailableCache = false;
  }
  return bwrapAvailableCache;
}

/** Expand a leading ~ using the OS home directory. */
function expandPattern(pattern: string, homeDir: string): string {
  if (!pattern.startsWith("~")) {
    return pattern;
  }
  return pattern.replace(/^~(?=$|[/\\])/, homeDir);
}

/**
 * Strip trailing wildcard segments to get the longest concrete path prefix.
 * e.g. "/Users/kaveri/**" → "/Users/kaveri"
 *      "/tmp/foo"         → "/tmp/foo"
 */
function patternToPath(pattern: string, homeDir: string): string {
  const expanded = expandPattern(pattern, homeDir);
  return expanded.replace(/[/\\]?\*.*$/, "") || "/";
}

function permAllowsWrite(perm: PermStr): boolean {
  return perm[1] === "w";
}

function shellEscape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Generate bwrap argument array for the given permissions config.
 *
 * Strategy:
 *   1. Start with --ro-bind / / (read-only view of entire host FS)
 *   2. For each rule with w bit: upgrade to --bind (read-write)
 *   3. For each deny[] entry: overlay with --tmpfs (empty, blocks reads too)
 *   4. Add /tmp and /dev as writable tmpfs mounts (required for most processes)
 *   5. When default is "---": use a more restrictive base (only bind explicit allow paths)
 */
export function generateBwrapArgs(
  config: AccessPolicyConfig,
  homeDir: string = os.homedir(),
): string[] {
  const args: string[] = [];
  const defaultPerm = config.default ?? "---";
  const defaultAllowsRead = defaultPerm[0] === "r";

  if (defaultAllowsRead) {
    // Permissive base: everything is read-only by default.
    args.push("--ro-bind", "/", "/");
  } else {
    // Restrictive base: only bind system paths needed to run processes.
    for (const p of SYSTEM_RO_BIND_PATHS) {
      args.push("--ro-bind-try", p, p);
    }
    // proc and dev are needed for most processes.
    args.push("--proc", "/proc");
    args.push("--dev", "/dev");
  }

  // Writable tmp and dev — required for normal process operation.
  args.push("--tmpfs", "/tmp");
  if (defaultAllowsRead) {
    // dev is already bound above; override with a real dev mount.
    args.push("--dev", "/dev");
  }

  // Apply rules: upgrade paths with w bit to read-write binds.
  // Sort by concrete path length ascending so less-specific mounts are applied
  // first — bwrap applies mounts in order, and later mounts win for overlapping
  // paths. Without sorting, a broad rw bind (e.g. ~/dev) could be emitted after
  // a narrow ro bind (~/dev/secret), wiping out the intended restriction.
  const ruleEntries = Object.entries(config.rules ?? {}).toSorted(
    ([a], [b]) => patternToPath(a, homeDir).length - patternToPath(b, homeDir).length,
  );
  for (const [pattern, perm] of ruleEntries) {
    const p = patternToPath(pattern, homeDir);
    if (!p || p === "/") {
      continue;
    } // root already handled above
    if (permAllowsWrite(perm)) {
      // Read-write bind (removes ro restriction for this subtree).
      args.push("--bind-try", p, p);
    } else if (defaultPerm[0] !== "r") {
      // Restrictive base: explicitly bind read-only paths that rules allow.
      args.push("--ro-bind-try", p, p);
    }
    // When base is permissive (ro-bind /), read-only rules need no extra step.
  }

  // deny[] entries: overlay with empty tmpfs — path exists but is empty.
  // tmpfs overlay hides the real contents regardless of how the path was expressed.
  for (const pattern of config.deny ?? []) {
    const p = patternToPath(pattern, homeDir);
    if (!p || p === "/") {
      continue;
    }
    args.push("--tmpfs", p);
  }

  // Separator before the command.
  args.push("--");

  return args;
}

/**
 * Wrap a shell command with bwrap using the given permissions config.
 * Returns the wrapped command string ready to pass as execCommand.
 */
export function wrapCommandWithBwrap(
  command: string,
  config: AccessPolicyConfig,
  homeDir: string = os.homedir(),
): string {
  const bwrapArgs = generateBwrapArgs(config, homeDir);
  const argStr = bwrapArgs.map((a) => (a === "--" ? "--" : shellEscape(a))).join(" ");
  return `bwrap ${argStr} /bin/sh -c ${shellEscape(command)}`;
}

import os from "node:os";
import { describe, expect, it } from "vitest";
import type { AccessPolicyConfig } from "../config/types.tools.js";
import { generateBwrapArgs, wrapCommandWithBwrap } from "./exec-sandbox-bwrap.js";

const HOME = os.homedir();

describe("generateBwrapArgs", () => {
  it("starts with --ro-bind / / when default allows reads", () => {
    const config: AccessPolicyConfig = { default: "r--" };
    const args = generateBwrapArgs(config, HOME);
    expect(args.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
  });

  it("does not use --ro-bind / / when default is ---", () => {
    const config: AccessPolicyConfig = { default: "---" };
    const args = generateBwrapArgs(config, HOME);
    // Should not contain root bind
    const rootBindIdx = args.findIndex(
      (a, i) => a === "--ro-bind" && args[i + 1] === "/" && args[i + 2] === "/",
    );
    expect(rootBindIdx).toBe(-1);
  });

  it("ends with --", () => {
    const config: AccessPolicyConfig = { default: "r--" };
    const args = generateBwrapArgs(config, HOME);
    expect(args[args.length - 1]).toBe("--");
  });

  it("adds --tmpfs for each deny entry", () => {
    const config: AccessPolicyConfig = {
      deny: [`${HOME}/.ssh/**`, `${HOME}/.gnupg/**`],
      default: "r--",
    };
    const args = generateBwrapArgs(config, HOME);
    const tmpfsMounts = args.map((a, i) => (a === "--tmpfs" ? args[i + 1] : null)).filter(Boolean);
    expect(tmpfsMounts).toContain(`${HOME}/.ssh`);
    expect(tmpfsMounts).toContain(`${HOME}/.gnupg`);
  });

  it("expands ~ in deny patterns using homeDir", () => {
    const config: AccessPolicyConfig = {
      deny: ["~/.ssh/**"],
      default: "r--",
    };
    const args = generateBwrapArgs(config, HOME);
    const tmpfsMounts = args.map((a, i) => (a === "--tmpfs" ? args[i + 1] : null)).filter(Boolean);
    expect(tmpfsMounts).toContain(`${HOME}/.ssh`);
  });

  it("adds --bind for paths with w bit in rules", () => {
    const config: AccessPolicyConfig = {
      rules: { [`${HOME}/workspace/**`]: "rw-" },
      default: "r--",
    };
    const args = generateBwrapArgs(config, HOME);
    const bindPairs: string[] = [];
    for (let i = 0; i < args.length - 2; i++) {
      if (args[i] === "--bind-try") {
        bindPairs.push(args[i + 1]);
      }
    }
    expect(bindPairs).toContain(`${HOME}/workspace`);
  });

  it("does not add --bind for read-only rules on permissive base", () => {
    const config: AccessPolicyConfig = {
      rules: { "/usr/bin/**": "r--" },
      default: "r--",
    };
    const args = generateBwrapArgs(config, HOME);
    // /usr/bin should NOT appear as a --bind-try (it's already ro-bound via /)
    const bindPairs: string[] = [];
    for (let i = 0; i < args.length - 2; i++) {
      if (args[i] === "--bind-try") {
        bindPairs.push(args[i + 1]);
      }
    }
    expect(bindPairs).not.toContain("/usr/bin");
  });

  it("deny entry tmpfs appears in args regardless of rule for that path", () => {
    const config: AccessPolicyConfig = {
      rules: { [`${HOME}/**`]: "rwx" },
      deny: [`${HOME}/.ssh/**`],
      default: "r--",
    };
    const args = generateBwrapArgs(config, HOME);
    const tmpfsMounts = args.map((a, i) => (a === "--tmpfs" ? args[i + 1] : null)).filter(Boolean);
    expect(tmpfsMounts).toContain(`${HOME}/.ssh`);
  });

  it("does not crash on empty config", () => {
    expect(() => generateBwrapArgs({}, HOME)).not.toThrow();
  });

  it("emits broader mounts before narrower ones so specific overrides win", () => {
    // ~/dev/** is rw, ~/dev/secret/** is ro. The ro bind MUST come after the rw
    // bind in the args so it takes precedence in bwrap's mount evaluation.
    const config: AccessPolicyConfig = {
      // Deliberately insert secret first so Object.entries() would yield it first
      // without sorting — proving the sort is what fixes the order.
      rules: {
        [`${HOME}/dev/secret/**`]: "r--",
        [`${HOME}/dev/**`]: "rw-",
      },
      default: "---",
    };
    const args = generateBwrapArgs(config, HOME);
    const bindArgs = args.filter((a) => a === "--bind-try" || a === "--ro-bind-try");
    const bindPaths = args
      .map((a, i) => (args[i - 1] === "--bind-try" || args[i - 1] === "--ro-bind-try" ? a : null))
      .filter(Boolean);

    const devIdx = bindPaths.indexOf(`${HOME}/dev`);
    const secretIdx = bindPaths.indexOf(`${HOME}/dev/secret`);
    // ~/dev (broader) must appear before ~/dev/secret (narrower).
    expect(devIdx).toBeGreaterThanOrEqual(0);
    expect(secretIdx).toBeGreaterThan(devIdx);
    // And the types must be right.
    expect(bindArgs[devIdx]).toBe("--bind-try");
    expect(bindArgs[secretIdx]).toBe("--ro-bind-try");
  });
});

describe("wrapCommandWithBwrap", () => {
  it("starts with bwrap", () => {
    const result = wrapCommandWithBwrap("ls /tmp", { default: "r--" }, HOME);
    expect(result).toMatch(/^bwrap /);
  });

  it("contains -- separator before the command", () => {
    const result = wrapCommandWithBwrap("ls /tmp", { default: "r--" }, HOME);
    expect(result).toContain("-- /bin/sh -c");
  });

  it("wraps command in /bin/sh -c", () => {
    const result = wrapCommandWithBwrap("cat /etc/hosts", { default: "r--" }, HOME);
    expect(result).toContain("/bin/sh -c");
    expect(result).toContain("cat /etc/hosts");
  });
});

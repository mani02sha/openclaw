import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ProcessSession } from "./bash-process-registry.js";
import { markExited } from "./bash-process-registry.js";
import type { ExecToolDetails } from "./bash-tools.exec-types.js";
import type {
  ExecProcessHandle,
  ExecProcessOutcome,
} from "./bash-tools.exec-runtime.js";
import type { BashSandboxConfig } from "./bash-tools.shared.js";
import {
  interruptOpenSandboxCommand,
  readOpenSandboxCommandStatus,
  runOpenSandboxCommand,
} from "./sandbox/opensandbox.js";

export async function runOpenSandboxExecProcess(params: {
  startedAt: number;
  command: string;
  execCommand: string;
  containerWorkdir?: string | null;
  sandbox: BashSandboxConfig;
  usePty: boolean;
  session: ProcessSession;
  onStdout: (data: string) => void;
  onStderr: (data: string) => void;
  onUpdate?: (partialResult: AgentToolResult<ExecToolDetails>) => void;
  emitUpdate: () => void;
  maybeNotifyOnExit: (session: ProcessSession, status: "completed" | "failed") => void;
}): Promise<ExecProcessHandle> {
  if (params.usePty) {
    throw new Error("PTY is not supported for sandbox.backend=opensandbox.");
  }
  const execdBaseUrl = params.sandbox.opensandbox?.execdBaseUrl?.trim();
  if (!execdBaseUrl) {
    throw new Error("OpenSandbox execd base URL is unavailable.");
  }

  const commandAbortController = new AbortController();
  let commandId: string | undefined;
  const forwardAbort = () => {
    commandAbortController.abort();
    if (commandId) {
      void interruptOpenSandboxCommand({
        execdBaseUrl,
        commandId,
        apiKey: params.sandbox.opensandbox?.apiKey,
      });
    }
  };

  if (params.onUpdate) {
    params.emitUpdate();
  }

  const promise = (async (): Promise<ExecProcessOutcome> => {
    const started = Date.now();
    const commandResult = await runOpenSandboxCommand({
      execdBaseUrl,
      apiKey: params.sandbox.opensandbox?.apiKey,
      command: params.execCommand,
      cwd: params.containerWorkdir ?? params.sandbox.containerWorkdir,
      background: false,
      signal: commandAbortController.signal,
      onInit: (id) => {
        commandId = id;
      },
      onStdout: params.onStdout,
      onStderr: params.onStderr,
    });
    let exitCode = commandResult.exitCode;
    const exitSignal: NodeJS.Signals | number | null = null;
    if (typeof exitCode !== "number" && commandResult.commandId) {
      const status = await readOpenSandboxCommandStatus({
        execdBaseUrl,
        commandId: commandResult.commandId,
        apiKey: params.sandbox.opensandbox?.apiKey,
      });
      exitCode = typeof status.exit_code === "number" ? status.exit_code : null;
    }
    const status: "completed" | "failed" =
      exitCode === 0 && !commandResult.error ? "completed" : "failed";
    markExited(params.session, exitCode ?? null, exitSignal, status);
    params.maybeNotifyOnExit(params.session, status);
    return {
      status,
      exitCode: exitCode ?? null,
      exitSignal,
      durationMs: Date.now() - started,
      aggregated: params.session.aggregated,
      timedOut: false,
      reason: commandResult.error,
    };
  })();

  params.session.onKill = () => {
    forwardAbort();
  };
  params.session.unsupportedInputReason =
    "Interactive process input is unsupported for sandbox backend=opensandbox.";

  return {
    session: params.session,
    startedAt: params.startedAt,
    promise,
    kill: forwardAbort,
  };
}

import {
  buildOpenSandboxHeaders,
  fetchOpenSandbox,
  fetchOpenSandboxJson,
} from "./opensandbox-client.js";

export type OpenSandboxCommandResult = {
  commandId?: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: string;
};

export async function readOpenSandboxCommandStatus(params: {
  execdBaseUrl: string;
  commandId: string;
  apiKey?: string;
}) {
  return await fetchOpenSandboxJson<{
    running?: boolean;
    exit_code?: number | null;
    error?: string;
    started_at?: string;
    finished_at?: string | null;
  }>(`${params.execdBaseUrl}/command/status/${encodeURIComponent(params.commandId)}`, {
    method: "GET",
    headers: buildOpenSandboxHeaders(params.apiKey),
  });
}

function parseSseChunk(
  chunk: string,
  onEvent: (event: Record<string, unknown>) => void,
) {
  const frames = chunk.split("\n\n");
  const remainder = frames.pop() ?? "";
  for (const frame of frames) {
    const line = frame
      .split(/\r?\n/)
      .find((item) => item.startsWith("data:"));
    if (!line) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (!payload) {
      continue;
    }
    try {
      onEvent(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      continue;
    }
  }
  return remainder;
}

export async function runOpenSandboxCommand(params: {
  execdBaseUrl: string;
  apiKey?: string;
  command: string;
  cwd?: string;
  background?: boolean;
  signal?: AbortSignal;
  onInit?: (commandId: string) => void;
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
}) {
  const response = await fetchOpenSandbox(`${params.execdBaseUrl}/command`, {
    method: "POST",
    headers: buildOpenSandboxHeaders(params.apiKey, {
      "content-type": "application/json",
      accept: "text/event-stream",
    }),
    body: JSON.stringify({
      command: params.command,
      cwd: params.cwd,
      background: params.background === true,
    }),
    signal: params.signal,
  });
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("OpenSandbox command stream body is unavailable.");
  }
  const decoder = new TextDecoder();
  let buffered = "";
  const result: OpenSandboxCommandResult = {
    stdout: "",
    stderr: "",
    exitCode: null,
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffered += decoder.decode(value, { stream: true });
    buffered = parseSseChunk(buffered, (event) => {
      const type = typeof event.type === "string" ? event.type : "";
      const text = typeof event.text === "string" ? event.text : "";
      if (type === "init" && text) {
        result.commandId = text;
        params.onInit?.(text);
        return;
      }
      if (type === "stdout") {
        result.stdout += text;
        params.onStdout?.(text);
        return;
      }
      if (type === "stderr") {
        result.stderr += text;
        params.onStderr?.(text);
        return;
      }
      if (type === "error") {
        result.error = text || result.error || "OpenSandbox command failed.";
        return;
      }
      if (type === "status" && text) {
        const maybeCode = Number.parseInt(text, 10);
        if (Number.isFinite(maybeCode)) {
          result.exitCode = maybeCode;
        }
      }
    });
  }
  if (buffered.trim()) {
    parseSseChunk(`${buffered}\n\n`, (event) => {
      const type = typeof event.type === "string" ? event.type : "";
      const text = typeof event.text === "string" ? event.text : "";
      if (type === "init" && text && !result.commandId) {
        result.commandId = text;
      }
    });
  }
  if (params.background && !result.commandId) {
    throw new Error("OpenSandbox background command did not return a command id.");
  }
  return result;
}

export async function readOpenSandboxCommandLogs(params: {
  execdBaseUrl: string;
  commandId: string;
  apiKey?: string;
  cursor?: number;
}) {
  const url = new URL(`${params.execdBaseUrl}/command/${encodeURIComponent(params.commandId)}/logs`);
  if (typeof params.cursor === "number") {
    url.searchParams.set("cursor", String(params.cursor));
  }
  const response = await fetch(url, {
    method: "GET",
    headers: buildOpenSandboxHeaders(params.apiKey),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(body.trim() || `OpenSandbox logs request failed (${response.status}).`);
  }
  return {
    body: await response.text(),
    cursorHeader: response.headers.get("EXECD-COMMANDS-TAIL-CURSOR") ?? undefined,
  };
}

export async function interruptOpenSandboxCommand(params: {
  execdBaseUrl: string;
  commandId: string;
  apiKey?: string;
}) {
  const url = new URL(`${params.execdBaseUrl}/command`);
  url.searchParams.set("id", params.commandId);
  const response = await fetch(url, {
    method: "DELETE",
    headers: buildOpenSandboxHeaders(params.apiKey),
  });
  if (!response.ok && response.status !== 404) {
    const body = await response.text().catch(() => "");
    throw new Error(body.trim() || `OpenSandbox interrupt failed (${response.status}).`);
  }
}

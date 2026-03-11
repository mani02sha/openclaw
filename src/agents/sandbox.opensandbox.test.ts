import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSandboxConfigForAgent } from "./sandbox/config.js";
import {
  ensureOpenSandboxRuntime,
  resetOpenSandboxRuntimesForTests,
  runOpenSandboxCommand,
} from "./sandbox/opensandbox.js";

type FetchRecord = {
  input: string;
  method: string;
  bodyText?: string;
};

const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sseResponse(frames: string[]) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(frame));
        }
        controller.close();
      },
    }),
    {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
      },
    },
  );
}

describe("opensandbox runtime", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetOpenSandboxRuntimesForTests();
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it("creates an opensandbox runtime, syncs workspace contents, and reuses healthy cache entries", async () => {
    const workspaceDir = await makeTempDir("openclaw-opensandbox-runtime-");
    await fs.mkdir(path.join(workspaceDir, "nested"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "root.txt"), "root-data");
    await fs.writeFile(path.join(workspaceDir, "nested", "child.txt"), "child-data");

    const requests: FetchRecord[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const record: FetchRecord = {
        input: url,
        method,
      };

      if (typeof init?.body === "string") {
        record.bodyText = init.body;
      } else if (init?.body instanceof FormData) {
        const metadata = init.body.get("metadata");
        const file = init.body.get("file");
        record.bodyText = [
          metadata instanceof Blob ? await metadata.text() : "",
          file instanceof Blob ? await file.text() : "",
        ].join("\n");
      }

      requests.push(record);

      if (url === "http://opensandbox.test/v1/sandboxes" && method === "POST") {
        return Response.json({ id: "sbx-test" });
      }
      if (
        url === "http://opensandbox.test/v1/sandboxes/sbx-test/endpoints/44772" &&
        method === "GET"
      ) {
        return Response.json({ endpoint: "opensandbox.test" });
      }
      if (url === "http://opensandbox.test/v1/sandboxes/sbx-test" && method === "GET") {
        return Response.json({ status: { state: "Running" } });
      }
      if (url === "http://opensandbox.test/health/ping" && method === "GET") {
        return new Response("ok", { status: 200 });
      }
      if (url === "http://opensandbox.test/directories" && method === "POST") {
        return Response.json({});
      }
      if (url === "http://opensandbox.test/files/upload" && method === "POST") {
        return Response.json({});
      }

      throw new Error(`Unhandled fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const cfg = resolveSandboxConfigForAgent({
      agents: {
        defaults: {
          sandbox: {
            backend: "opensandbox",
            mode: "all",
            opensandbox: {
              endpoint: "http://opensandbox.test",
            },
          },
        },
      },
    });

    const runtime = await ensureOpenSandboxRuntime({
      cfg,
      scopeKey: "agent:main",
      sessionKey: "agent:main:task",
      workspaceDir,
    });
    const reused = await ensureOpenSandboxRuntime({
      cfg,
      scopeKey: "agent:main",
      sessionKey: "agent:main:task",
      workspaceDir,
    });

    const createCalls = requests.filter(
      (request) =>
        request.input === "http://opensandbox.test/v1/sandboxes" && request.method === "POST",
    );
    const uploadBodies = requests
      .filter((request) => request.input === "http://opensandbox.test/files/upload")
      .map((request) => request.bodyText ?? "");
    const directoryBodies = requests
      .filter((request) => request.input === "http://opensandbox.test/directories")
      .map((request) => request.bodyText ?? "");

    expect(runtime.sandboxId).toBe("sbx-test");
    expect(runtime.execdBaseUrl).toBe("http://opensandbox.test");
    expect(reused).toBe(runtime);
    expect(createCalls).toHaveLength(1);
    expect(directoryBodies.some((body) => body.includes("/workspace/nested"))).toBe(true);
    expect(
      uploadBodies.some(
        (body) => body.includes('"path":"/workspace/root.txt"') && body.includes("root-data"),
      ),
    ).toBe(true);
    expect(
      uploadBodies.some(
        (body) =>
          body.includes('"path":"/workspace/nested/child.txt"') && body.includes("child-data"),
      ),
    ).toBe(true);
  });

  it("parses streamed command output and exit status", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url === "http://opensandbox.test/command" && method === "POST") {
        return sseResponse([
          'data: {"type":"init","text":"cmd-123"}\n\n',
          'data: {"type":"stdout","text":"hello "}\n\ndata: {"type":"stdout","text":"world"}\n\n',
          'data: {"type":"stderr","text":"warn"}\n\n',
          'data: {"type":"status","text":"0"}\n\n',
          'data: {"type":"execution_complete"}\n\n',
        ]);
      }
      throw new Error(`Unhandled fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const initIds: string[] = [];

    const result = await runOpenSandboxCommand({
      execdBaseUrl: "http://opensandbox.test",
      command: "echo hello",
      onInit: (commandId) => initIds.push(commandId),
      onStdout: (text) => stdoutChunks.push(text),
      onStderr: (text) => stderrChunks.push(text),
    });

    expect(result).toMatchObject({
      commandId: "cmd-123",
      stdout: "hello world",
      stderr: "warn",
      exitCode: 0,
    });
    expect(initIds).toEqual(["cmd-123"]);
    expect(stdoutChunks).toEqual(["hello ", "world"]);
    expect(stderrChunks).toEqual(["warn"]);
  });
});

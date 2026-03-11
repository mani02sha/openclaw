import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runExecProcess } from "./bash-tools.exec-runtime.js";
import { resolveSandboxContext } from "./sandbox/context.js";
import { createSandboxFsBridge } from "./sandbox/fs-bridge.js";
import { resetOpenSandboxRuntimesForTests } from "./sandbox/opensandbox.js";

type RemoteEntry =
  | { type: "file"; data: Buffer; modifiedAt: string }
  | { type: "directory"; modifiedAt: string };

const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function nowIso() {
  return new Date().toISOString();
}

async function readFormDataUpload(body: FormData) {
  const metadata = body.get("metadata");
  const file = body.get("file");
  return {
    metadataText: metadata instanceof Blob ? await metadata.text() : "",
    fileText: file instanceof Blob ? await file.text() : "",
    fileBuffer:
      file instanceof Blob
        ? Buffer.from(new Uint8Array(await file.arrayBuffer()))
        : Buffer.alloc(0),
  };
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

describe("opensandbox integration path", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetOpenSandboxRuntimesForTests();
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it("connects sandbox context, fs bridge, and exec runtime through the opensandbox backend", async () => {
    const workspaceDir = await makeTempDir("openclaw-opensandbox-path-");
    await fs.writeFile(path.join(workspaceDir, "seed.txt"), "seed");

    const remoteFs = new Map<string, RemoteEntry>([
      ["/workspace", { type: "directory", modifiedAt: nowIso() }],
    ]);
    const commandBodies: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";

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
        const payload = JSON.parse((init?.body as string | undefined) ?? "{}") as Record<
          string,
          unknown
        >;
        for (const dirPath of Object.keys(payload)) {
          remoteFs.set(dirPath, { type: "directory", modifiedAt: nowIso() });
        }
        return Response.json({});
      }
      if (
        url === "http://opensandbox.test/files/upload" &&
        method === "POST" &&
        init?.body instanceof FormData
      ) {
        const upload = await readFormDataUpload(init.body);
        const metadata = JSON.parse(upload.metadataText) as { path: string };
        remoteFs.set(metadata.path, {
          type: "file",
          data: upload.fileBuffer,
          modifiedAt: nowIso(),
        });
        return Response.json({});
      }
      if (url.startsWith("http://opensandbox.test/files/info") && method === "GET") {
        const requestUrl = new URL(url);
        const filePath = requestUrl.searchParams.get("path") ?? "";
        const entry = remoteFs.get(filePath);
        if (!entry) {
          return new Response("not found", { status: 404 });
        }
        return Response.json({
          [filePath]: {
            size: entry.type === "file" ? entry.data.length : 0,
            modifiedAt: entry.modifiedAt,
            mode: entry.type === "directory" ? 0o040755 : 0o100644,
          },
        });
      }
      if (url.startsWith("http://opensandbox.test/files/download") && method === "GET") {
        const requestUrl = new URL(url);
        const filePath = requestUrl.searchParams.get("path") ?? "";
        const entry = remoteFs.get(filePath);
        if (!entry || entry.type !== "file") {
          return new Response("not found", { status: 404 });
        }
        return new Response(new Uint8Array(entry.data), { status: 200 });
      }
      if (url === "http://opensandbox.test/files/mv" && method === "POST") {
        const payload = JSON.parse((init?.body as string | undefined) ?? "[]") as Array<{
          src: string;
          dest: string;
        }>;
        for (const move of payload) {
          const entry = remoteFs.get(move.src);
          if (!entry) {
            return new Response("not found", { status: 404 });
          }
          remoteFs.set(move.dest, entry);
          remoteFs.delete(move.src);
        }
        return Response.json({});
      }
      if (url.startsWith("http://opensandbox.test/files?") && method === "DELETE") {
        const requestUrl = new URL(url);
        const filePath = requestUrl.searchParams.get("path") ?? "";
        remoteFs.delete(filePath);
        return new Response(null, { status: 200 });
      }
      if (url.startsWith("http://opensandbox.test/directories?") && method === "DELETE") {
        const requestUrl = new URL(url);
        const filePath = requestUrl.searchParams.get("path") ?? "";
        for (const key of remoteFs.keys()) {
          if (key === filePath || key.startsWith(`${filePath}/`)) {
            remoteFs.delete(key);
          }
        }
        return new Response(null, { status: 200 });
      }
      if (url === "http://opensandbox.test/command" && method === "POST") {
        commandBodies.push((init?.body as string | undefined) ?? "");
        return sseResponse([
          'data: {"type":"init","text":"cmd-456"}\n\n',
          'data: {"type":"stdout","text":"sandbox output"}\n\n',
          'data: {"type":"status","text":"0"}\n\n',
          'data: {"type":"execution_complete"}\n\n',
        ]);
      }

      throw new Error(`Unhandled fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const sandbox = await resolveSandboxContext({
      config: {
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
          list: [{ id: "main" }],
        },
      },
      sessionKey: "agent:main:task",
      workspaceDir,
    });

    expect(sandbox?.backend).toBe("opensandbox");
    if (!sandbox) {
      throw new Error("Expected sandbox context.");
    }

    const bridge = createSandboxFsBridge({ sandbox });
    await bridge.writeFile({ filePath: "notes.txt", data: "hello opensandbox" });
    const stat = await bridge.stat({ filePath: "notes.txt" });
    const content = await bridge.readFile({ filePath: "notes.txt" });
    await bridge.rename({ from: "notes.txt", to: "nested/renamed.txt" });
    await bridge.remove({ filePath: "nested/renamed.txt", force: true });

    expect(stat?.type).toBe("file");
    expect(content.toString("utf8")).toBe("hello opensandbox");
    expect(remoteFs.has("/workspace/notes.txt")).toBe(false);
    expect(remoteFs.has("/workspace/nested/renamed.txt")).toBe(false);

    const execHandle = await runExecProcess({
      command: "echo sandbox output",
      workdir: workspaceDir,
      env: {},
      sandbox: {
        backend: "opensandbox",
        containerName: sandbox.containerName,
        workspaceDir: sandbox.workspaceDir,
        containerWorkdir: sandbox.containerWorkdir,
        opensandbox: sandbox.opensandbox,
      },
      containerWorkdir: sandbox.containerWorkdir,
      usePty: false,
      warnings: [],
      maxOutput: 20_000,
      pendingMaxOutput: 10_000,
      notifyOnExit: false,
      timeoutSec: null,
    });
    const execResult = await execHandle.promise;

    expect(execResult.status).toBe("completed");
    expect(execResult.exitCode).toBe(0);
    expect(execResult.aggregated).toContain("sandbox output");
    expect(commandBodies).toHaveLength(1);
    expect(commandBodies[0]).toContain('"cwd":"/workspace"');
    expect(commandBodies[0]).toContain('"command":"echo sandbox output"');
  });
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { HeicConverter } from "../../src/heic-converter.js";
import { HomeboxClient } from "../../src/homebox-client.js";
import { runWithRequestSignal } from "../../src/request-context.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;
let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  await started?.close();
  await mock?.close();
  client = undefined;
  started = undefined;
  mock = undefined;
});

describe("request cancellation", () => {
  it("aborts a Homebox HTTP request from the request signal", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/status") {
        res.on("close", () => undefined);
        return;
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    const homebox = new HomeboxClient(mock.url, 5_000, 1024 * 1024, 1024 * 1024);
    const controller = new AbortController();
    const pending = runWithRequestSignal(controller.signal, () => homebox.status());
    controller.abort();

    await expect(pending).rejects.toThrow(/cancelled/);
  });

  it("propagates a tool-call abort to the Homebox request", async () => {
    let received!: () => void;
    let closed!: () => void;
    const requestSeen = new Promise<void>((resolve) => {
      received = resolve;
    });
    const connectionClosed = new Promise<void>((resolve) => {
      closed = resolve;
    });
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/status") {
        res.on("close", closed);
        received();
        return;
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer(testConfig(mock.url));
    client = new Client({ name: "homebox-cancellation-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));

    const controller = new AbortController();
    const pending = client.callTool({ name: "homebox_status", arguments: {} }, undefined, { signal: controller.signal });
    await requestSeen;
    controller.abort();

    await expect(pending).rejects.toBeDefined();
    // The SDK aborts the caller-side request but does not close the HTTP transport;
    // closing it is what a harness does when it terminates the request context.
    await client.close();
    client = undefined;
    expect(await within(connectionClosed, 2_000), "mock Homebox connection closed before timeout").toBe(true);
  });

  it("stops local file work with an aborted signal", async () => {
    const root = await mkdtemp(join(tmpdir(), "homebox-cancel-"));
    try {
      await writeFile(join(root, "file.bin"), Buffer.alloc(256 * 1024));
      const homebox = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024 * 1024, 1024 * 1024, root);
      const controller = new AbortController();
      controller.abort();

      await expect(runWithRequestSignal(controller.signal, () => homebox.hashLocalFile("file.bin"))).rejects.toThrow(/cancelled/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not start a HEIC worker with an aborted signal", async () => {
    const heic = await readFile(resolve("tests/fixtures/heic/flat-64.heic"));
    const converter = new HeicConverter(1, 5_000);
    const controller = new AbortController();
    controller.abort();

    await expect(converter.convert(heic, controller.signal)).rejects.toThrow(/cancelled/);
  });
});

async function within(promise: Promise<void>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
}

function testConfig(homeboxBaseUrl: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    toolProfile: "full",
    timeoutMs: 30_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

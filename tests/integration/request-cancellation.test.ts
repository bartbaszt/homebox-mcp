import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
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
    const requestSeen = new Promise<void>((resolve) => {
      received = resolve;
    });
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/status") {
        received();
        res.on("close", () => undefined);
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
  });

  it("does not start a HEIC worker with an aborted signal", async () => {
    const heic = await readFile(resolve("tests/fixtures/heic/flat-64.heic"));
    const converter = new HeicConverter(1, 5_000);
    const controller = new AbortController();
    controller.abort();

    await expect(converter.convert(heic, controller.signal)).rejects.toThrow(/cancelled/);
  });
});

function testConfig(homeboxBaseUrl: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    timeoutMs: 30_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

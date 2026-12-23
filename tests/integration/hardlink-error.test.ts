import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const linkState = vi.hoisted(() => ({ code: "ENOTSUP" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async () => {
      const error = new Error("link failed") as NodeJS.ErrnoException;
      error.code = linkState.code;
      throw error;
    },
  };
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import type { AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;
let localRoot: string;

beforeEach(async () => {
  localRoot = await mkdtemp(join(tmpdir(), "homebox-hardlink-"));
});

afterEach(async () => {
  await started?.close();
  await mock?.close();
  await rm(localRoot, { recursive: true, force: true });
  started = undefined;
  mock = undefined;
});

describe("download publication", () => {
  it.each([
    { code: "ENOTSUP", expected: "hard links are not supported on this filesystem (ENOTSUP)" },
    { code: "EPERM", expected: "permission denied (EPERM)" },
  ])("reports link failure $code", async ({ code, expected }) => {
    linkState.code = code;
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/entity-1/attachments/att-1") {
        res.writeHead(200, { "content-type": "application/pdf", "content-length": "7" });
        res.end("payload");
        return;
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer(testConfig(mock.url, localRoot));
    const client = new Client({ name: "homebox-hardlink-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));

    const result = await client.callTool({
      name: "homebox_download_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", attachmentId: "att-1", saveTo: "file.pdf" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(expected);

    await client.close();
  });
});

function testConfig(homeboxBaseUrl: string, localFileRoot: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    localFileRoot,
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

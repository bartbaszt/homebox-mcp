import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { HomeboxClient } from "../../src/homebox-client.js";
import { runWithRequestSignal } from "../../src/request-context.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

const PAYLOAD = Buffer.from("PDF attachment payload");

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;
let localRoot: string;

beforeEach(async () => {
  localRoot = await mkdtemp(join(tmpdir(), "homebox-save-"));
});

afterEach(async () => {
  await started?.close();
  await mock?.close();
  await rm(localRoot, { recursive: true, force: true });
  started = undefined;
  mock = undefined;
});

describe("attachment download to disk", () => {
  it("saves to saveTo and omits base64 from the result", async () => {
    await mkdir(join(localRoot, "downloads"));
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_download_attachment",
      arguments: { token: "Bearer test-token", itemId: "entity-1", attachmentId: "att-1", saveTo: "downloads/report.pdf" },
    });

    expect(result.isError).not.toBe(true);
    const saved = result.structuredContent as Record<string, unknown>;
    expect(saved.base64).toBeUndefined();
    expect(saved.contentType).toBe("application/pdf");
    expect(saved.contentLength).toBe(PAYLOAD.byteLength);
    expect(String(saved.relativePath)).toMatch(/downloads[\\/]report\.pdf$/);
    expect(await readFile(String(saved.savedPath))).toEqual(PAYLOAD);
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining("Saved to") })]),
    );
    expect(await temporaryFiles()).toEqual([]);

    await client.close();
  });

  it("never overwrites an existing file with saveTo", async () => {
    await writeFile(join(localRoot, "report.pdf"), "old");
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_download_attachment",
      arguments: { token: "Bearer test-token", itemId: "entity-1", attachmentId: "att-1", saveTo: "report.pdf" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("saveTo already exists");
    expect(await readFile(join(localRoot, "report.pdf"), "utf8")).toBe("old");
    expect(await temporaryFiles()).toEqual([]);

    await client.close();
  });

  it("rejects saveTo outside HOMEBOX_MCP_LOCAL_FILE_ROOT", async () => {
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_download_attachment",
      arguments: { token: "Bearer test-token", itemId: "entity-1", attachmentId: "att-1", saveTo: "../escape.pdf" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("HOMEBOX_MCP_LOCAL_FILE_ROOT");

    await client.close();
  });

  it("writes every byte of a large streamed download", async () => {
    const large = Buffer.alloc(512 * 1024, 0x42);
    const { client } = await connectClient(large);

    const result = await client.callTool({
      name: "homebox_download_attachment",
      arguments: { token: "Bearer test-token", itemId: "entity-1", attachmentId: "att-1", saveTo: "large.bin" },
    });

    expect(result.isError).not.toBe(true);
    const saved = result.structuredContent as Record<string, unknown>;
    expect(saved.contentLength).toBe(large.byteLength);
    expect(await readFile(String(saved.savedPath))).toEqual(large);

    await client.close();
  });

  it("does not publish a file cancelled right before publication", async () => {
    const { client } = await connectClient();
    const controller = new AbortController();
    const original = (HomeboxClient.prototype as unknown as { publishDownloadFile: (temp: string, target: unknown) => Promise<string> }).publishDownloadFile;
    const spy = vi.spyOn(HomeboxClient.prototype as unknown as { publishDownloadFile: (temp: string, target: unknown) => Promise<string> }, "publishDownloadFile")
      .mockImplementation(function (this: HomeboxClient, temp: string, target: unknown) {
        controller.abort();
        return original.call(this, temp, target);
      });

    try {
      await expect(runWithRequestSignal(controller.signal, () =>
        started!.state.homebox.downloadEntityAttachmentToFile("Bearer test-token", "entity-1", "att-1", { saveTo: "cancel.bin" }),
      )).rejects.toThrow(/cancelled/);
      await expect(readFile(join(localRoot, "cancel.bin"))).rejects.toBeDefined();
      expect(await temporaryFiles()).toEqual([]);
    } finally {
      spy.mockRestore();
    }

    await client.close();
  });

  it("removes a partial file when the download exceeds the limit mid-stream", async () => {
    const oversized = Buffer.alloc(1024 * 1024 + 1, 0x41);
    const { client } = await connectClient(oversized, false);

    const result = await client.callTool({
      name: "homebox_download_attachment",
      arguments: { token: "Bearer test-token", itemId: "entity-1", attachmentId: "att-1", saveTo: "too-big.bin" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("MAX_DOWNLOAD_BYTES");
    await expect(readFile(join(localRoot, "too-big.bin"))).rejects.toBeDefined();
    expect(await temporaryFiles()).toEqual([]);

    await client.close();
  });

  it("generates a unique name in saveDirectory", async () => {
    await mkdir(join(localRoot, "downloads"));
    await writeFile(join(localRoot, "downloads", "report.pdf"), "old");
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_download_attachment",
      arguments: { token: "Bearer test-token", itemId: "entity-1", attachmentId: "att-1", saveDirectory: "downloads", fileName: "report" },
    });

    expect(result.isError).not.toBe(true);
    const saved = result.structuredContent as Record<string, unknown>;
    expect(String(saved.savedPath)).toMatch(/report-1\.pdf$/);
    expect(await readFile(String(saved.savedPath))).toEqual(PAYLOAD);
    expect(await readFile(join(localRoot, "downloads", "report.pdf"), "utf8")).toBe("old");

    await client.close();
  });
});

/** Downloads are written to .homebox-mcp-tmp/<instance>/ first, so the whole tree has to be searched. */
async function temporaryFiles(): Promise<string[]> {
  return (await readdir(localRoot, { recursive: true })).filter((name) => name.endsWith(".part"));
}

async function connectClient(payload: Buffer = PAYLOAD, advertiseLength = true): Promise<{ client: Client }> {
  mock = await startMockHomebox((req, res) => {
    if (req.method === "GET" && req.path === "/api/v1/entities/entity-1/attachments/att-1") {
      res.writeHead(200, advertiseLength
        ? { "content-type": "application/pdf", "content-length": String(payload.byteLength) }
        : { "content-type": "application/pdf" });
      res.end(payload);
      return;
    }
    json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
  });
  started = await startServer(testConfig(mock.url, "mcp-secret", localRoot));

  const client = new Client({ name: "homebox-attachment-save-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { Authorization: "Bearer mcp-secret" } },
  });
  await client.connect(transport);
  return { client };
}

function testConfig(homeboxBaseUrl: string, apiToken: string, localFileRoot: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    apiToken,
    localFileRoot,
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("PNGDATA")]);

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;
let localRoot: string;

beforeEach(async () => {
  localRoot = await mkdtemp(join(tmpdir(), "homebox-photo-stream-"));
});

afterEach(async () => {
  await started?.close();
  await mock?.close();
  await rm(localRoot, { recursive: true, force: true });
  started = undefined;
  mock = undefined;
});

describe("photo workflow streaming", () => {
  it("streams a filePath primary photo upload", async () => {
    await writeFile(join(localRoot, "photo.png"), PNG);
    const { client } = await connectClient((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1") return json(res, 200, { id: "item-1", attachments: [] });
      if (req.method === "POST" && req.path === "/api/v1/entities/item-1/attachments") {
        return json(res, 201, { id: "att-1", title: "photo.png", type: "photo", mimeType: "image/png", primary: true });
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });

    const result = await client.callTool({ name: "homebox_upload_primary_photo_from_file", arguments: { token: "Bearer test-token", itemId: "item-1", filePath: "photo.png" } });

    expect(result.isError).not.toBe(true);
    const upload = mock?.requests.find((request) => request.method === "POST" && request.path === "/api/v1/entities/item-1/attachments");
    expect(upload?.bodyText).toContain('filename="photo.png"');
    expect(upload?.bodyText).toContain("PNGDATA");

    await client.close();
  });

  it("uploads a filePath photo when the server cannot write to the local file root", async () => {
    await writeFile(join(localRoot, "photo.png"), PNG);
    await writeFile(join(localRoot, ".homebox-mcp-tmp"), "");
    const { client } = await connectClient((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1") return json(res, 200, { id: "item-1", attachments: [] });
      if (req.method === "POST" && req.path === "/api/v1/entities/item-1/attachments") {
        return json(res, 201, { id: "att-1", title: "photo.png", type: "photo", mimeType: "image/png", primary: true });
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });

    const result = await client.callTool({ name: "homebox_ensure_primary_photo", arguments: { token: "Bearer test-token", itemId: "item-1", filePath: "photo.png" } });

    expect(result.isError).not.toBe(true);
    const upload = mock?.requests.find((request) => request.method === "POST" && request.path === "/api/v1/entities/item-1/attachments");
    expect(upload?.bodyText).toContain('filename="photo.png"');
    expect(upload?.bodyText).toContain("PNGDATA");

    await client.close();
  });

  it("removes stale instance directories at startup and keeps fresh ones", async () => {
    const base = join(localRoot, ".homebox-mcp-tmp");
    const staleDir = join(base, "instance-stale");
    const freshDir = join(base, "instance-fresh");
    await mkdir(staleDir, { recursive: true });
    await mkdir(freshDir, { recursive: true });
    await writeFile(join(staleDir, "download.part"), "old");
    await writeFile(join(freshDir, "download.part"), "new");
    await writeFile(join(localRoot, "keep.txt"), "keep");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(staleDir, old, old);

    const { client } = await connectClient((req, res) => json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` }));

    const names = await readdir(base);
    expect(names).not.toContain("instance-stale");
    expect(names).toContain("instance-fresh");
    expect(await readdir(freshDir)).toContain("download.part");
    expect(await readdir(localRoot)).toContain("keep.txt");

    await client.close();
  });

  it("uploads the snapshot even when the source file changes during the upload", async () => {
    const sourcePath = join(localRoot, "photo.png");
    await writeFile(sourcePath, PNG);
    const changed = Buffer.concat([PNG.subarray(0, 8), Buffer.from("CHANGED")]);
    const { client } = await connectClient(
      (req, res) => {
        if (req.method === "GET" && req.path === "/api/v1/entities/item-1") return json(res, 200, { id: "item-1", attachments: [] });
        if (req.method === "POST" && req.path === "/api/v1/entities/item-1/attachments") {
          return json(res, 201, { id: "att-1", title: "photo.png", type: "photo", mimeType: "image/png", primary: true });
        }
        json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
      },
      async (req) => {
        if (req.method === "POST" && req.url === "/api/v1/entities/item-1/attachments") await writeFile(sourcePath, changed);
      },
    );

    const result = await client.callTool({ name: "homebox_upload_primary_photo_from_file", arguments: { token: "Bearer test-token", itemId: "item-1", filePath: "photo.png" } });

    expect(result.isError).not.toBe(true);
    const upload = mock?.requests.find((request) => request.method === "POST" && request.path === "/api/v1/entities/item-1/attachments");
    expect(upload?.bodyText).toContain("PNGDATA");
    expect(upload?.bodyText).not.toContain("CHANGED");
    expect(await readdir(localRoot)).toEqual(["photo.png"]);

    await client.close();
  });

  it("does not hash a filePath photo when dedupe is off", async () => {
    await writeFile(join(localRoot, "photo.png"), PNG);
    const { client } = await connectClient((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1") return json(res, 200, { id: "item-1", attachments: [] });
      if (req.method === "POST" && req.path === "/api/v1/entities/item-1/attachments") {
        return json(res, 201, { id: "att-1", title: "photo.png", type: "photo", mimeType: "image/png", primary: true });
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    const hashSpy = vi.spyOn(started!.state.homebox, "hashLocalFile");

    const result = await client.callTool({ name: "homebox_ensure_primary_photo", arguments: { token: "Bearer test-token", itemId: "item-1", filePath: "photo.png", dedupeMode: "none" } });

    expect(result.isError).not.toBe(true);
    expect(hashSpy).not.toHaveBeenCalled();
    hashSpy.mockRestore();

    await client.close();
  });

  it("hashes a filePath photo without buffering it and reuses a hash match", async () => {
    await writeFile(join(localRoot, "photo.png"), PNG);
    const { client } = await connectClient((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1") {
        return json(res, 200, { id: "item-1", attachments: [{ id: "att-old", title: "old.png", type: "photo", mimeType: "image/png" }] });
      }
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1/attachments/att-old") {
        res.statusCode = 200;
        res.setHeader("content-type", "image/png");
        res.end(PNG);
        return;
      }
      if (req.method === "PUT" && req.path === "/api/v1/entities/item-1/attachments/att-old") {
        return json(res, 200, { id: "att-old", primary: true, type: "photo" });
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });

    const result = await client.callTool({ name: "homebox_ensure_primary_photo", arguments: { token: "Bearer test-token", itemId: "item-1", filePath: "photo.png", dedupeMode: "hash" } });

    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.structuredContent)).toContain("att-old");
    expect(mock?.requests.find((request) => request.method === "PUT")?.body).toEqual({ title: "old.png", type: "photo", primary: true });
    expect(mock?.requests.some((request) => request.method === "POST" && request.path === "/api/v1/entities/item-1/attachments")).toBe(false);

    await client.close();
  });

  it("does not reuse a same-named photo with different content", async () => {
    await writeFile(join(localRoot, "photo.png"), PNG);
    const different = Buffer.concat([PNG.subarray(0, 8), Buffer.from("DIFFERENT")]);
    const { client } = await connectClient((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1") {
        return json(res, 200, { id: "item-1", attachments: [{ id: "att-old", title: "photo.png", type: "photo", mimeType: "image/png" }] });
      }
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1/attachments/att-old") {
        res.statusCode = 200;
        res.setHeader("content-type", "image/png");
        res.end(different);
        return;
      }
      if (req.method === "POST" && req.path === "/api/v1/entities/item-1/attachments") {
        return json(res, 201, { id: "att-new", title: "photo.png", type: "photo", mimeType: "image/png", primary: true });
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });

    const result = await client.callTool({ name: "homebox_ensure_primary_photo", arguments: { token: "Bearer test-token", itemId: "item-1", filePath: "photo.png" } });

    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.structuredContent)).toContain("content differs");
    expect(mock?.requests.some((request) => request.method === "POST" && request.path === "/api/v1/entities/item-1/attachments")).toBe(true);

    await client.close();
  });

  it.each([
    { photo: "a same-named photo", title: "photo.png" },
    { photo: "a photo without a title", title: "" },
  ])("reuses $photo when the content hash matches and keeps it titled", async ({ title }) => {
    await writeFile(join(localRoot, "photo.png"), PNG);
    const { client } = await connectClient((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1") {
        return json(res, 200, { id: "item-1", attachments: [{ id: "att-old", title, type: "photo", mimeType: "image/png" }] });
      }
      if (req.method === "GET" && req.path === "/api/v1/entities/item-1/attachments/att-old") {
        res.statusCode = 200;
        res.setHeader("content-type", "image/png");
        res.end(PNG);
        return;
      }
      if (req.method === "PUT" && req.path === "/api/v1/entities/item-1/attachments/att-old") {
        return json(res, 200, { id: "att-old", primary: true, type: "photo" });
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });

    const result = await client.callTool({ name: "homebox_ensure_primary_photo", arguments: { token: "Bearer test-token", itemId: "item-1", filePath: "photo.png" } });

    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.structuredContent)).toContain("att-old");
    expect(mock?.requests.find((request) => request.method === "PUT")?.body).toEqual({ title: "photo.png", type: "photo", primary: true });
    expect(mock?.requests.some((request) => request.method === "POST" && request.path === "/api/v1/entities/item-1/attachments")).toBe(false);

    await client.close();
  });
});

async function connectClient(handler: Parameters<typeof startMockHomebox>[0], beforeBody?: (req: IncomingMessage) => void | Promise<void>): Promise<{ client: Client }> {
  mock = await startMockHomebox(handler, { beforeBody });
  started = await startServer(testConfig(mock.url, localRoot));

  const client = new Client({ name: "homebox-photo-stream-test", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));
  return { client };
}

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

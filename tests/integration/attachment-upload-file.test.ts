import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

const FILE_CONTENT = "hello from disk";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;
let localRoot: string;

beforeEach(async () => {
  localRoot = await mkdtemp(join(tmpdir(), "homebox-upload-"));
});

afterEach(async () => {
  await started?.close();
  await mock?.close();
  await rm(localRoot, { recursive: true, force: true });
  started = undefined;
  mock = undefined;
});

describe("attachment upload from local file", () => {
  it("uploads filePath content without base64 in the arguments", async () => {
    await writeFile(join(localRoot, "note.txt"), FILE_CONTENT);
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", filePath: "note.txt" },
    });

    expect(result.isError).not.toBe(true);
    const upload = mock?.requests.find((request) => request.method === "POST" && request.path === "/api/v1/entities/entity-1/attachments");
    expect(upload).toBeDefined();
    expect(upload?.bodyText).toContain("note.txt");
    expect(upload?.bodyText).toContain(FILE_CONTENT);

    await client.close();
  });

  it("streams a multi-chunk filePath upload with an exact content length", async () => {
    const content = "A".repeat(256 * 1024);
    await writeFile(join(localRoot, "large.txt"), content);
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", filePath: "large.txt" },
    });

    expect(result.isError).not.toBe(true);
    const upload = mock?.requests.find((request) => request.method === "POST" && request.path === "/api/v1/entities/entity-1/attachments");
    expect(upload).toBeDefined();
    expect(upload?.bodyText).toContain('filename="large.txt"');
    expect(upload?.bodyText).toContain(content);
    expect(Number(upload?.headers["content-length"])).toBe(Buffer.byteLength(upload?.bodyText ?? ""));

    await client.close();
  });

  it("fails when the file shrinks while streaming", async () => {
    const shrinkPath = join(localRoot, "shrink.txt");
    await writeFile(shrinkPath, "B".repeat(8 * 1024 * 1024));
    const { client } = await connectClient(async (req) => {
      if (req.method !== "POST") return;
      req.pause();
      await truncate(shrinkPath, 0);
      req.resume();
    });

    const result = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", filePath: "shrink.txt" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/Local file changed while it was being uploaded|Homebox API request failed/);

    await client.close();
  });

  it("sanitizes path separators in uploaded file names", async () => {
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", fileName: "../evil/name.txt", base64: Buffer.from("x").toString("base64") },
    });

    expect(result.isError).not.toBe(true);
    const upload = mock?.requests.find((request) => request.method === "POST" && request.path === "/api/v1/entities/entity-1/attachments");
    expect(upload?.bodyText).toContain('filename=".._evil_name.txt"');
    expect(upload?.bodyText).toContain('name=".._evil_name.txt"');
    expect(upload?.bodyText).not.toContain('filename="../evil/name.txt"');

    await client.close();
  });

  it("rejects a contentType with CR/LF before upload", async () => {
    await writeFile(join(localRoot, "note.txt"), FILE_CONTENT);
    const { client } = await connectClient();

    const fileResult = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", filePath: "note.txt", contentType: "text/plain\r\nX-Injected: true" },
    });
    expect(fileResult.isError).toBe(true);
    expect(JSON.stringify(fileResult.content)).toContain("contentType must be a valid MIME type");

    const base64Result = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", fileName: "note.txt", base64: Buffer.from(FILE_CONTENT).toString("base64"), contentType: "text/plain\r\nX-Injected: true" },
    });
    expect(base64Result.isError).toBe(true);
    expect(JSON.stringify(base64Result.content)).toContain("contentType must be a valid MIME type");
    expect(mock?.requests.some((request) => request.method === "POST")).not.toBe(true);

    await client.close();
  });

  it("keeps a valid parameterized contentType and sanitizes unusual file names", async () => {
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: {
        token: "Bearer test-token",
        entityId: "entity-1",
        fileName: "a\"\r\nb.txt",
        base64: Buffer.from(FILE_CONTENT).toString("base64"),
        contentType: "text/plain; charset=utf-8",
      },
    });

    expect(result.isError).not.toBe(true);
    const upload = mock?.requests.find((request) => request.method === "POST" && request.path === "/api/v1/entities/entity-1/attachments");
    expect(upload?.bodyText).toContain("Content-Type: text/plain; charset=utf-8");
    expect(upload?.bodyText).toContain('filename="a___b.txt"');
    expect(upload?.bodyText).not.toContain("a\"\r\nb.txt");

    await client.close();
  });

  it("rejects filePath outside HOMEBOX_MCP_LOCAL_FILE_ROOT", async () => {
    const outside = join(localRoot, "..", `homebox-outside-${process.pid}.txt`);
    await writeFile(outside, FILE_CONTENT);
    try {
      const { client } = await connectClient();

      const result = await client.callTool({
        name: "homebox_upload_entity_attachment",
        arguments: { token: "Bearer test-token", entityId: "entity-1", filePath: outside },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("HOMEBOX_MCP_LOCAL_FILE_ROOT");
      expect(mock?.requests.some((request) => request.method === "POST")).not.toBe(true);

      await client.close();
    } finally {
      await rm(outside, { force: true });
    }
  });

  it("requires exactly one of base64 or filePath", async () => {
    await writeFile(join(localRoot, "note.txt"), FILE_CONTENT);
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", filePath: "note.txt", fileName: "note.txt", base64: Buffer.from(FILE_CONTENT).toString("base64") },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Provide exactly one of base64 or filePath");

    await client.close();
  });
});

describe("base64 uploads", () => {
  const uploads = [
    ["homebox_upload_entity_attachment", { entityId: "entity-1" }],
    ["homebox_upload_attachment", { itemId: "entity-1" }],
    ["homebox_import_entities", {}],
    ["homebox_import_group_zip", {}],
  ] as const;
  const invalid = [`data:text/plain;base64,${Buffer.from(FILE_CONTENT).toString("base64")}`, "not base64!", "aGVsb"];

  it.each(uploads)("%s sends nothing when the data is not base64", async (name, target) => {
    const { client } = await connectClient();

    for (const base64 of invalid) {
      const result = await client.callTool({ name, arguments: { token: "Bearer test-token", ...target, fileName: "note.txt", base64 } });
      expect(result.isError, base64).toBe(true);
      expect(JSON.stringify(result.content)).toContain("base64 is not valid base64 data");
    }
    expect(mock?.requests.some((request) => request.method === "POST")).not.toBe(true);

    await client.close();
  });

  // "a?b>c" needs both characters that differ between the two alphabets, and padding.
  it.each([
    ["standard", "YT9iPmM/fn4+Pz4="],
    ["unpadded", "YT9iPmM/fn4+Pz4"],
    ["URL-safe", "YT9iPmM_fn4-Pz4"],
    ["line-wrapped", "YT9iPmM/\r\nfn4+Pz4=\n"],
  ])("stores the same content for %s base64", async (_form, base64) => {
    const { client } = await connectClient();

    const result = await client.callTool({
      name: "homebox_upload_entity_attachment",
      arguments: { token: "Bearer test-token", entityId: "entity-1", fileName: "note.txt", base64 },
    });

    expect(result.isError).not.toBe(true);
    expect(mock?.requests.find((request) => request.method === "POST")?.bodyText).toContain("\r\n\r\na?b>c?~~>?>\r\n");

    await client.close();
  });
});

async function connectClient(beforeBody?: (req: IncomingMessage) => void | Promise<void>): Promise<{ client: Client }> {
  mock = await startMockHomebox((req, res) => {
    if (req.method === "GET" && req.path === "/api/v1/entities/entity-1") return json(res, 200, { id: "entity-1", attachments: [] });
    if (req.method === "POST" && req.path === "/api/v1/entities/entity-1/attachments") {
      json(res, 201, { id: "att-new", title: "note.txt", type: "attachment" });
      return;
    }
    json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
  }, { beforeBody });
  started = await startServer(testConfig(mock.url, "mcp-secret", localRoot));

  const client = new Client({ name: "homebox-attachment-upload-test", version: "0.1.0" });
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
    maxUploadBytes: 16 * 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

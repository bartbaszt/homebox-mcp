import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig, type AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxRequest, type MockHomeboxServer } from "../support/mock-homebox.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;
let localRoot: string | undefined;

afterEach(async () => {
  await started?.close();
  await mock?.close();
  if (localRoot) await rm(localRoot, { recursive: true, force: true });
  started = undefined;
  mock = undefined;
  localRoot = undefined;
});

describe("read-only mode", () => {
  it("allows login and reads but blocks Homebox writes before they leave the process", async () => {
    const requests: MockHomeboxRequest[] = [];
    mock = await startMockHomebox((req, res) => {
      requests.push(req);
      if (req.method === "GET" && req.path === "/api/v1/groups/all") return json(res, 200, []);
      if (req.method === "POST" && req.path === "/api/v1/users/login") return json(res, 200, { token: "hb_read_only" });
      if (req.method === "GET" && req.path === "/api/v1/users/self") return json(res, 200, { item: { id: "user-1" } });
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer({ ...testConfig(mock.url), readOnly: true });

    const client = new Client({ name: "homebox-read-only-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));

    const health = await fetch(new URL("/health", started.url));
    expect(await health.json()).toMatchObject({ readOnly: true, allowLocalWrites: false });

    const tools = await client.listTools();
    for (const name of ["homebox_download_entity_attachment", "homebox_download_attachment"]) {
      expect(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, name).toBe(false);
    }

    const login = await client.callTool({ name: "homebox_login", arguments: { username: "tester", password: "secret" } });
    expect(login.isError).not.toBe(true);

    const collections = await client.callTool({ name: "homebox_list_collections", arguments: { token: "Bearer hb_read_only" } });
    expect(collections.isError).not.toBe(true);

    const create = await client.callTool({
      name: "homebox_create_item",
      arguments: { token: "Bearer hb_read_only", body: { name: "Drill" } },
    });
    expect(create.isError).toBe(true);
    expect(textContent(create)).toMatch(/Read-only mode \(HOMEBOX_MCP_READ_ONLY\) blocks POST \/api\/v1\/entities/);

    expect(requests.some((req) => req.method === "POST" && req.path === "/api/v1/entities")).toBe(false);
    await client.close();
  });

  it("blocks local saves in read-only mode", async () => {
    const { client } = await startDownloadServer({ readOnly: true });

    const health = await fetch(new URL("/health", started!.url));
    expect(await health.json()).toMatchObject({ readOnly: true, allowLocalWrites: false });

    const result = await client.callTool({ name: "homebox_download_entity_attachment", arguments: downloadArgs({ saveTo: "saved.txt" }) });
    expect(result.isError).toBe(true);
    expect(textContent(result)).toMatch(/Local file writes are disabled/);
    await expect(readFile(join(localRoot!, "saved.txt"))).rejects.toBeDefined();

    await client.close();
  });

  it("allows local saves in read-only mode when explicitly enabled", async () => {
    const { client } = await startDownloadServer({ readOnly: true, allowLocalWrites: true });

    const health = await fetch(new URL("/health", started!.url));
    expect(await health.json()).toMatchObject({ readOnly: true, allowLocalWrites: true });

    const result = await client.callTool({ name: "homebox_download_entity_attachment", arguments: downloadArgs({ saveTo: "saved.txt" }) });
    expect(result.isError).not.toBe(true);
    await expect(readFile(join(localRoot!, "saved.txt"), "utf8")).resolves.toBe("downloaded body");

    await client.close();
  });

  it("blocks local saves when local writes are disabled without read-only mode", async () => {
    const { client } = await startDownloadServer({ allowLocalWrites: false });

    const result = await client.callTool({ name: "homebox_download_entity_attachment", arguments: downloadArgs({ saveTo: "saved.txt" }) });
    expect(result.isError).toBe(true);
    expect(textContent(result)).toMatch(/Local file writes are disabled/);
    await expect(readFile(join(localRoot!, "saved.txt"))).rejects.toBeDefined();

    await client.close();
  });

  it("derives the local-write default from read-only mode", () => {
    const base = { HOMEBOX_BASE_URL: "http://127.0.0.1:1", HOMEBOX_MCP_TRANSPORT: "stdio" } as NodeJS.ProcessEnv;

    expect(loadConfig(base).allowLocalWrites).toBe(true);
    expect(loadConfig({ ...base, HOMEBOX_MCP_READ_ONLY: "true" }).allowLocalWrites).toBe(false);
    expect(loadConfig({ ...base, HOMEBOX_MCP_READ_ONLY: "true", HOMEBOX_MCP_ALLOW_LOCAL_WRITES: "true" }).allowLocalWrites).toBe(true);
  });
});

function downloadArgs(extra: Record<string, unknown>): Record<string, unknown> {
  return { token: "Bearer hb_read_only", entityId: "entity-1", attachmentId: "att-1", ...extra };
}

async function startDownloadServer(overrides: Partial<AppConfig>): Promise<{ client: Client }> {
  localRoot = await mkdtemp(join(tmpdir(), "homebox-read-only-"));
  mock = await startMockHomebox((req, res) => {
    if (req.method === "GET" && req.path === "/api/v1/entities/entity-1/attachments/att-1") {
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain");
      res.end("downloaded body");
      return;
    }
    json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
  });
  started = await startServer({ ...testConfig(mock.url), localFileRoot: localRoot, ...overrides });

  const client = new Client({ name: "homebox-read-only-download-test", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));
  return { client };
}

function textContent(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  return content?.map((entry) => entry.text ?? "").join("\n") ?? "";
}

function testConfig(homeboxBaseUrl: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

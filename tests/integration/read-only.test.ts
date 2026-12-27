import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig, type AppConfig } from "../../src/config.js";
import { HomeboxClient } from "../../src/homebox-client.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;
let localRoot: string | undefined;

const token = "Bearer hb_read_only";

afterEach(async () => {
  await started?.close();
  await mock?.close();
  if (localRoot) await rm(localRoot, { recursive: true, force: true });
  started = undefined;
  mock = undefined;
  localRoot = undefined;
});

describe("read-only mode", () => {
  it("allows login and reads and does not offer tools that write", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/groups/all") return json(res, 200, []);
      if (req.method === "POST" && req.path === "/api/v1/users/login") return json(res, 200, { token: "hb_read_only" });
      if (req.method === "GET" && req.path === "/api/v1/users/self") return json(res, 200, { item: { id: "user-1" } });
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer({ ...testConfig(mock.url), toolProfile: "full", readOnly: true });
    const client = await connect(started.url);

    const health = await fetch(new URL("/health", started.url));
    expect(await health.json()).toMatchObject({ readOnly: true, allowLocalWrites: false });

    const login = await client.callTool({ name: "homebox_login", arguments: { username: "tester", password: "secret" } });
    expect(login.isError).not.toBe(true);
    const collections = await client.callTool({ name: "homebox_list_collections", arguments: { token } });
    expect(collections.isError).not.toBe(true);

    const create = await client.callTool({ name: "homebox_create_item", arguments: { token, name: "Drill" } });
    expect(create.isError).toBe(true);
    expect(textContent(create)).toMatch(/homebox_create_item not found/);

    // The generic request keeps GET only, so a write does not even reach the client layer.
    const generic = await client.callTool({ name: "homebox_api_request", arguments: { token, method: "POST", path: "/api/v1/entities" } });
    expect(generic.isError).toBe(true);

    expect(mock.requests.filter((req) => req.method !== "GET").map((req) => req.path)).toEqual(["/api/v1/users/login"]);
    await client.close();
  });

  it("removes the options that write from the tools that stay", async () => {
    mock = await startMockHomebox((_req, res) => json(res, 500, { error: "Unexpected Homebox request" }));
    started = await startServer({ ...testConfig(mock.url), toolProfile: "full", readOnly: true });
    const client = await connect(started.url);
    const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    const parameters = (name: string): string[] => Object.keys(tools.get(name)?.inputSchema.properties ?? {});

    expect(parameters("homebox_resolve_tags")).not.toContain("createMissing");
    expect(parameters("homebox_resolve_location")).not.toContain("createMissing");
    expect(parameters("homebox_get_labelmaker_label")).not.toContain("print");
    expect(parameters("homebox_download_attachment")).not.toContain("saveTo");
    expect(parameters("homebox_download_attachment")).not.toContain("saveDirectory");
    expect(parameters("homebox_api_request")).not.toContain("body");
    expect(parameters("homebox_api_request")).not.toContain("confirm");

    for (const name of ["resolve_tags", "resolve_location", "get_labelmaker_label", "download_attachment", "api_request"]) {
      expect(tools.get(`homebox_${name}`)?.annotations?.readOnlyHint, name).toBe(true);
    }
    await client.close();
  });

  it("blocks Homebox writes in the client, whichever tool sends them", async () => {
    mock = await startMockHomebox((_req, res) => json(res, 200, {}));
    const client = readOnlyClient(mock.url);

    await expect(client.createItem(token, { name: "Drill" })).rejects.toThrow(/Read-only mode \(HOMEBOX_MCP_READ_ONLY\) blocks POST \/api\/v1\/entities/);
    await expect(client.deleteEntity(token, "item-1")).rejects.toThrow(/Read-only mode \(HOMEBOX_MCP_READ_ONLY\) blocks DELETE/);
    await expect(client.apiRequest("PUT", "/api/v1/groups", { token, body: {} })).rejects.toThrow(/Read-only mode \(HOMEBOX_MCP_READ_ONLY\) blocks PUT/);
    expect(mock.requests).toEqual([]);
  });

  it("blocks printing, although Homebox prints on a GET request", async () => {
    mock = await startMockHomebox((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "image/png");
      res.end("png");
    });
    const client = readOnlyClient(mock.url);

    const blocked = /Read-only mode \(HOMEBOX_MCP_READ_ONLY\) blocks printing/;
    await expect(client.labelmaker(token, "item", "item-1", true)).rejects.toThrow(blocked);
    await expect(client.apiRequest("GET", "/api/v1/labelmaker/item/item-1?print=true", { token })).rejects.toThrow(blocked);
    await expect(client.apiRequest("GET", "/api/v1/%6cabelmaker/item/item-1", { token, query: { print: true } })).rejects.toThrow(blocked);
    expect(mock.requests).toEqual([]);

    await expect(client.labelmaker(token, "item", "item-1", false)).resolves.toMatchObject({ contentType: "image/png" });
    expect(mock.requests).toHaveLength(1);
  });

  it("blocks local saves in read-only mode", async () => {
    const client = await startDownloadServer({ readOnly: true });

    const health = await fetch(new URL("/health", started!.url));
    expect(await health.json()).toMatchObject({ readOnly: true, allowLocalWrites: false });

    await expectNoLocalSave(client);
  });

  it("allows local saves in read-only mode when explicitly enabled", async () => {
    const client = await startDownloadServer({ readOnly: true, allowLocalWrites: true });

    const health = await fetch(new URL("/health", started!.url));
    expect(await health.json()).toMatchObject({ readOnly: true, allowLocalWrites: true });

    const result = await client.callTool({ name: "homebox_download_attachment", arguments: { ...downloadArgs, saveTo: "saved.txt" } });
    expect(result.isError).not.toBe(true);
    await expect(readFile(join(localRoot!, "saved.txt"), "utf8")).resolves.toBe("downloaded body");
    await client.close();
  });

  it("blocks local saves when local writes are disabled without read-only mode", async () => {
    await expectNoLocalSave(await startDownloadServer({ allowLocalWrites: false }));
  });

  it("derives the local-write default from read-only mode", () => {
    const base = { HOMEBOX_BASE_URL: "http://127.0.0.1:1", HOMEBOX_MCP_TRANSPORT: "stdio" } as NodeJS.ProcessEnv;

    expect(loadConfig(base).allowLocalWrites).toBe(true);
    expect(loadConfig({ ...base, HOMEBOX_MCP_READ_ONLY: "true" }).allowLocalWrites).toBe(false);
    expect(loadConfig({ ...base, HOMEBOX_MCP_READ_ONLY: "true", HOMEBOX_MCP_ALLOW_LOCAL_WRITES: "true" }).allowLocalWrites).toBe(true);
  });
});

const downloadArgs = { token, itemId: "entity-1", attachmentId: "att-1" };

/** The parameter is gone from the tool, and the client refuses it on its own as well. */
async function expectNoLocalSave(client: Client): Promise<void> {
  const save = await client.callTool({ name: "homebox_download_attachment", arguments: { ...downloadArgs, saveTo: "saved.txt" } });
  expect(save.isError).toBe(true);
  expect(textContent(save)).toMatch(/saveTo/);

  const plain = await client.callTool({ name: "homebox_download_attachment", arguments: downloadArgs });
  expect(plain.isError).not.toBe(true);

  const homebox = new HomeboxClient(mock!.url, 5_000, 1024, 1024, localRoot, false, false);
  await expect(homebox.downloadEntityAttachmentToFile(token, "entity-1", "att-1", { saveTo: "saved.txt" })).rejects.toThrow(/Local file writes are disabled/);

  await expect(readdir(localRoot!)).resolves.toEqual([]);
  await client.close();
}

function readOnlyClient(url: string): HomeboxClient {
  return new HomeboxClient(url, 5_000, 1024, 1024, undefined, true);
}

async function startDownloadServer(overrides: Partial<AppConfig>): Promise<Client> {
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
  return connect(started.url);
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: "homebox-read-only-test", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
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

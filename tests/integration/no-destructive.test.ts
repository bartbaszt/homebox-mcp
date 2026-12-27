import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";
import { HomeboxClient } from "../../src/homebox-client.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;

afterEach(async () => {
  await started?.close();
  await mock?.close();
  started = undefined;
  mock = undefined;
});

const token = "Bearer hb_no_destructive";

describe("HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false", () => {
  it("is enabled by default and can be switched off", () => {
    const base = { HOMEBOX_BASE_URL: "http://127.0.0.1:1", HOMEBOX_MCP_TRANSPORT: "stdio" } as NodeJS.ProcessEnv;

    expect(loadConfig(base).allowDestructive).toBe(true);
    expect(loadConfig({ ...base, HOMEBOX_MCP_ALLOW_DESTRUCTIVE: "false" }).allowDestructive).toBe(false);
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_ALLOW_DESTRUCTIVE: "nope" })).toThrow(/HOMEBOX_MCP_ALLOW_DESTRUCTIVE must be true or false/);
  });

  it("offers no deletion but keeps creating and editing", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "POST" && req.path === "/api/v1/tags") return json(res, 201, { id: "tag-1", name: "new" });
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer({
      homeboxBaseUrl: mock.url,
      host: "127.0.0.1",
      port: 0,
      mcpPath: "/mcp",
      timeoutMs: 5_000,
      maxUploadBytes: 1024 * 1024,
      maxDownloadBytes: 1024 * 1024,
      allowDestructive: false,
      toolProfile: "full",
    });
    const client = new Client({ name: "homebox-no-destructive-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));

    const health = await fetch(new URL("/health", started.url));
    expect(await health.json()).toMatchObject({ allowDestructive: false });

    const tools = (await client.listTools()).tools;
    const names = tools.map((tool) => tool.name);
    expect(names.filter((name) => /delete|remove|wipe|zero|cleanup|import_inventory/.test(name))).toEqual([]);
    expect(names).toContain("homebox_update_item");
    const method = tools.find((tool) => tool.name === "homebox_api_request")?.inputSchema.properties?.method as { enum?: string[] } | undefined;
    expect(method?.enum).toEqual(["GET", "POST", "PUT", "PATCH"]);

    const wipe = await client.callTool({ name: "homebox_api_request", arguments: { token, method: "POST", path: "/api/v1/actions/wipe-inventory", confirm: true } });
    expect(wipe.isError).toBe(true);
    expect(JSON.stringify(wipe.content)).toContain("HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false");
    expect(mock.requests).toEqual([]);

    const create = await client.callTool({ name: "homebox_api_request", arguments: { token, method: "POST", path: "/api/v1/tags", body: { name: "new" }, confirm: true } });
    expect(create.isError).not.toBe(true);
    await client.close();
  });

  it.each([
    ["DELETE", "/api/v1/entities/item-1"],
    ["DELETE", "/api/v1/users/self"],
    ["POST", "/api/v1/actions/wipe-inventory"],
    ["POST", "api/v1/actions/wipe-inventory/"],
    ["POST", "/api/v1//actions/wipe-inventory"],
    ["POST", "/api/v1/entities/../actions/wipe-inventory"],
    ["POST", "/api/v1/%61ctions/wipe-inventory"],
    ["POST", "/api/v1/ACTIONS/WIPE-INVENTORY"],
    ["POST", "/api/v1/actions/zero-item-time-fields"],
    // A CSV row with a known import reference replaces the whole item.
    ["POST", "/api/v1/entities/import"],
    ["POST", "api/v1/entities/import/"],
    ["POST", "/api/v1/entities/%69mport"],
    ["POST", "/api/v1/Entities/Import"],
  ] as const)("rejects the generic request %s %s", async (method, path) => {
    const client = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024, 1024, undefined, false, true, 100, 1, 1_000, true, false);

    await expect(client.apiRequest(method, path, { token })).rejects.toThrow(/HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false blocks/);
  });
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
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

describe("destructive tool confirmation", () => {
  it("requires confirm=true for destructive typed tools", async () => {
    const { client } = await connectClient();

    const listed = await client.listTools();
    const deleteItem = listed.tools.find((entry) => entry.name === "homebox_delete_item");
    const apiRequest = listed.tools.find((entry) => entry.name === "homebox_api_request");
    expect((deleteItem?.inputSchema.properties as Record<string, unknown> | undefined)?.confirm).toBeDefined();
    expect((apiRequest?.inputSchema.properties as Record<string, unknown> | undefined)?.confirm).toBeDefined();

    const blocked = await client.callTool({
      name: "homebox_delete_item",
      arguments: { token: "hb_test", itemId: "item-1" },
    });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain("homebox_delete_item requires confirm=true");
    expect(mock?.requests).toHaveLength(0);

    const allowed = await client.callTool({
      name: "homebox_delete_item",
      arguments: { token: "hb_test", itemId: "item-1", confirm: true },
    });
    expect(allowed.isError).not.toBe(true);
    expect(mock?.requests.some((request) => request.method === "DELETE" && request.path === "/api/v1/entities/item-1")).toBe(true);

    await client.close();
  });

  it("gates only mutating generic API requests", async () => {
    const { client } = await connectClient();

    const read = await client.callTool({
      name: "homebox_api_request",
      arguments: { token: "hb_test", method: "GET", path: "/api/v1/status" },
    });
    expect(read.isError).not.toBe(true);
    expect(mock?.requests.some((request) => request.method === "GET" && request.path === "/api/v1/status")).toBe(true);

    const blocked = await client.callTool({
      name: "homebox_api_request",
      arguments: { token: "hb_test", method: "POST", path: "/api/v1/tags", body: { name: "new" } },
    });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain("homebox_api_request requires confirm=true");
    expect(mock?.requests.some((request) => request.method === "POST" && request.path === "/api/v1/tags")).not.toBe(true);

    const allowed = await client.callTool({
      name: "homebox_api_request",
      arguments: { token: "hb_test", method: "POST", path: "/api/v1/tags", body: { name: "new" }, confirm: true },
    });
    expect(allowed.isError).not.toBe(true);
    expect(mock?.requests.some((request) => request.method === "POST" && request.path === "/api/v1/tags")).toBe(true);

    await client.close();
  });
});

async function connectClient(): Promise<{ client: Client }> {
  mock = await startMockHomebox((req, res) => {
    if (req.method === "DELETE" && req.path === "/api/v1/entities/item-1") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === "GET" && req.path === "/api/v1/status") {
      json(res, 200, { status: "ok" });
      return;
    }
    if (req.method === "POST" && req.path === "/api/v1/tags") {
      json(res, 201, { id: "tag-1", name: "new" });
      return;
    }
    json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
  });
  started = await startServer(testConfig(mock.url));

  const client = new Client({ name: "homebox-destructive-confirmation-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { Authorization: "Bearer mcp-secret" } },
  });
  await client.connect(transport);
  return { client };
}

function testConfig(homeboxBaseUrl: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    apiToken: "mcp-secret",
    toolProfile: "full",
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

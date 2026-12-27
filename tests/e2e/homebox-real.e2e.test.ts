import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { e2eEnabled, testAccess, type TestAccess } from "../support/e2e-access.js";

describe.skipIf(!e2eEnabled)("real Homebox E2E over HTTP MCP", () => {
  let started: StartedServer;
  let client: Client;
  let access: TestAccess;

  beforeAll(async () => {
    access = await testAccess();
    started = await startServer(testConfig(access.url));
    client = new Client({ name: "homebox-mcp-real-e2e", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: "Bearer e2e-mcp-token" } },
    });
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
    await started?.close();
  });

  it("rejects unauthenticated external MCP requests", async () => {
    const response = await fetch(started.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(response.status).toBe(401);
  });

  it("confirms real status, login, authorization and read-only API queries", async () => {
    const status = await call(client, "homebox_status", {});
    expect(status).toMatchObject({ health: true });

    const login = await call(client, "homebox_login", {
      username: access.login,
      password: access.password,
    });
    const sessionKey = String(login.sessionKey);
    expect(sessionKey.length).toBeGreaterThan(10);

    const refreshed = await call(client, "homebox_refresh_session", { sessionKey });
    expect(refreshed.sessionKey).toBe(sessionKey);

    const collections = await call(client, "homebox_list_collections", { sessionKey });
    expect(asArray(collections).length).toBeGreaterThanOrEqual(1);

    const items = await call(client, "homebox_list_items", { sessionKey, pageSize: 5 });
    expect(items).toHaveProperty("items");
    expect(Array.isArray(items.items)).toBe(true);

    const itemList = items.items as Array<{ id: string }>;
    if (itemList.length > 0) {
      const item = await call(client, "homebox_get_item", { sessionKey, itemId: itemList[0].id });
      expect(item.id).toBe(itemList[0].id);

      const attachments = await call(client, "homebox_list_attachments", { sessionKey, itemId: itemList[0].id });
      expect(Array.isArray(asArray(attachments))).toBe(true);
    }

    const locations = await call(client, "homebox_list_locations", { sessionKey });
    expect(Array.isArray(asArray(locations))).toBe(true);

    const tags = await call(client, "homebox_list_tags", { sessionKey });
    expect(Array.isArray(asArray(tags))).toBe(true);

    const fields = await call(client, "homebox_list_custom_fields", { sessionKey });
    const fieldNames = asArray(fields);
    expect(Array.isArray(fieldNames)).toBe(true);

    if (fieldNames.length > 0) {
      const fieldValues = await call(client, "homebox_list_custom_fields", { sessionKey, field: String(fieldNames[0]) });
      expect(Array.isArray(asArray(fieldValues))).toBe(true);
    }

    const genericStatus = await call(client, "homebox_api_request", { sessionKey, method: "GET", path: "/api/v1/status" });
    expect(genericStatus).toMatchObject({ health: true });

    const badSession = await client.callTool({ name: "homebox_list_items", arguments: { sessionKey: "missing-session" } });
    expect(badSession.isError).toBe(true);

    const logout = await call(client, "homebox_logout", { sessionKey });
    expect(logout.removed).toBe(true);
  });

  it("confirms maintenance, notifiers and templates endpoints", async () => {
    const login = await call(client, "homebox_login", {
      username: access.login,
      password: access.password,
    });
    const sessionKey = String(login.sessionKey);

    const maintenance = await call(client, "homebox_list_maintenance", { sessionKey });
    expect(Array.isArray(asArray(maintenance))).toBe(true);

    const maintenanceCompleted = await call(client, "homebox_list_maintenance", { sessionKey, status: "completed" });
    expect(Array.isArray(asArray(maintenanceCompleted))).toBe(true);

    const notifiers = await call(client, "homebox_list_notifiers", { sessionKey });
    expect(Array.isArray(asArray(notifiers))).toBe(true);

    const templates = await call(client, "homebox_list_templates", { sessionKey });
    expect(Array.isArray(asArray(templates))).toBe(true);

    await call(client, "homebox_logout", { sessionKey });
  });

  it("confirms v0.27 entity-type, currency and statistics endpoints", async () => {
    const login = await call(client, "homebox_login", {
      username: access.login,
      password: access.password,
    });
    const sessionKey = String(login.sessionKey);

    const currencies = await call(client, "homebox_list_currencies", { sessionKey });
    expect(Array.isArray(asArray(currencies))).toBe(true);

    const entityTypes = await call(client, "homebox_list_entity_types", { sessionKey });
    expect(Array.isArray(asArray(entityTypes))).toBe(true);

    const total = await call(client, "homebox_get_statistics", { sessionKey });
    expect(total).toHaveProperty("totalItems");
    for (const by of ["location", "tag"]) {
      expect(Array.isArray(asArray(await call(client, "homebox_get_statistics", { sessionKey, by })))).toBe(true);
    }
    const prices = await call(client, "homebox_get_statistics", { sessionKey, by: "purchase_price", start: "2020-01-01", end: "2020-12-31" });
    expect(String(prices.start)).toContain("2020-01-01");

    await call(client, "homebox_logout", { sessionKey });
  });
});

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (result.isError) {
    const text = result.content.map((content) => (content.type === "text" ? content.text : "")).join("\n");
    throw new Error(`${name} failed: ${text}`);
  }
  return result.structuredContent ?? {};
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.data)) return record.data;
    if (Array.isArray(record.items)) return record.items;
  }
  throw new Error("Expected an array or an object containing data/items array");
}

function testConfig(homeboxBaseUrl: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    apiToken: "e2e-mcp-token",
    toolProfile: "full",
    timeoutMs: 30_000,
    maxUploadBytes: 10 * 1024 * 1024,
    maxDownloadBytes: 10 * 1024 * 1024,
  };
}

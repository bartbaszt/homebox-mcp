import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { e2eDisposableEnabled, e2eEnabled, testAccess, type TestAccess } from "../support/e2e-access.js";

type JsonRecord = Record<string, unknown>;

const SEED = {
  item: "e2e-read-item",
  location: "e2e-read-location",
  tag: "e2e-read-tag",
  field: "E2E Field",
  value: "e2e-value",
  doneService: "e2e-done-service",
  plannedService: "e2e-planned-service",
};

/** A reference by ID and name, which every listed record has. */
const NAMED = expect.objectContaining({ id: expect.any(String), name: expect.any(String) });

describe.skipIf(!e2eEnabled)("real Homebox E2E over HTTP MCP", () => {
  let started: StartedServer;
  let client: Client;
  let access: TestAccess;
  let sessionKey: string;
  /**
   * The suite only reads from an existing account. On a disposable instance it first creates this item,
   * so that the reads have known data to find.
   */
  let seededItemId: string | undefined;

  beforeAll(async () => {
    access = await testAccess();
    started = await startServer(testConfig(access.url));
    client = new Client({ name: "homebox-mcp-real-e2e", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: "Bearer e2e-mcp-token" } },
    });
    await client.connect(transport);
    sessionKey = await login();
    if (e2eDisposableEnabled) seededItemId = await seed();
  });

  afterAll(async () => {
    if (sessionKey) await call("homebox_logout", { sessionKey });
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

  it("reports a healthy Homebox, also through the generic request", async () => {
    await expect(call("homebox_status", {})).resolves.toMatchObject({ health: true });
    await expect(call("homebox_api_request", { sessionKey, method: "GET", path: "/api/v1/status" })).resolves.toMatchObject({ health: true });
  });

  it("keeps the session key over a refresh and forgets it at logout", async () => {
    const ownKey = await login();

    await expect(call("homebox_refresh_session", { sessionKey: ownKey })).resolves.toMatchObject({ sessionKey: ownKey });
    await expect(call("homebox_logout", { sessionKey: ownKey })).resolves.toMatchObject({ removed: true });

    const afterLogout = await client.callTool({ name: "homebox_list_items", arguments: { sessionKey: ownKey } });
    expect(afterLogout.isError).toBe(true);
    expect(JSON.stringify(afterLogout.content)).toContain("Unknown sessionKey");
  });

  it("lists the collections with their currency", async () => {
    const collections = await list("homebox_list_collections");

    expect(collections.length).toBeGreaterThanOrEqual(1);
    for (const collection of collections) {
      expect(collection).toMatchObject({ id: expect.any(String), name: expect.any(String), currency: expect.stringMatching(/^[A-Z]{3}$/) });
    }
  });

  it("offers an entity type for items and one for locations", async () => {
    const types = await list("homebox_list_entity_types");

    expect(types).toContainEqual(expect.objectContaining({ isLocation: false }));
    expect(types).toContainEqual(expect.objectContaining({ isLocation: true }));
  });

  it("lists the currencies with their decimal places", async () => {
    const currencies = await list("homebox_list_currencies");

    expect(currencies).toContainEqual(expect.objectContaining({ code: "PLN", decimals: 2 }));
  });

  it("lists items, locations and tags with their IDs and names", async () => {
    for (const [tool, seededName] of [
      ["homebox_list_items", SEED.item],
      ["homebox_list_locations", SEED.location],
      ["homebox_list_tags", SEED.tag],
    ]) {
      const entries = await list(tool, tool === "homebox_list_tags" ? {} : { pageSize: 100 });

      expect(entries, tool).toEqual(entries.map(() => NAMED));
      if (seededItemId) expect(entries, tool).toContainEqual(expect.objectContaining({ name: seededName }));
    }
  });

  it("reads one item with its details and attachments", async ({ skip }) => {
    const itemId = seededItemId ?? (await list("homebox_list_items", { pageSize: 1 }))[0]?.id;
    skip(!itemId, "the account has no item");

    const item = await call("homebox_get_item", { sessionKey, itemId });
    expect(item).toMatchObject({ id: itemId, name: expect.any(String) });
    await expect(list("homebox_list_attachments", { itemId })).resolves.toEqual(item.attachments);
    if (seededItemId) {
      expect(item).toMatchObject({
        name: SEED.item,
        parent: { name: SEED.location },
        tags: [{ name: SEED.tag }],
        fields: [{ name: SEED.field, textValue: SEED.value }],
        attachments: [],
      });
    }
  });

  it("lists the custom field names and the values of one field", async () => {
    const names = (await call("homebox_list_custom_fields", { sessionKey })).data as string[];
    const [field = SEED.field] = names;
    const values = (await call("homebox_list_custom_fields", { sessionKey, field })).data as string[];

    expect(names).toEqual(names.map(() => expect.any(String)));
    expect(values).toEqual(values.map(() => expect.any(String)));
    if (seededItemId) {
      expect(names).toEqual([SEED.field]);
      expect(values).toEqual([SEED.value]);
    }
  });

  it("splits the maintenance log into scheduled and completed entries", async () => {
    const all = await list("homebox_list_maintenance");
    const scheduled = await list("homebox_list_maintenance", { status: "scheduled" });
    const completed = await list("homebox_list_maintenance", { status: "completed" });

    expect(ids(all)).toEqual(ids([...scheduled, ...completed]));
    if (seededItemId) {
      expect(scheduled.map((entry) => entry.name)).toEqual([SEED.plannedService]);
      expect(completed.map((entry) => entry.name)).toEqual([SEED.doneService]);
    }
  });

  it("lists notifiers and templates", async () => {
    for (const tool of ["homebox_list_notifiers", "homebox_list_templates"]) {
      const entries = await list(tool);

      expect(entries, tool).toEqual(entries.map(() => NAMED));
      if (seededItemId) expect(entries, tool).toEqual([]);
    }
  });

  it("counts the inventory, its locations and tags, and the purchase prices of a period", async () => {
    const total = await call("homebox_get_statistics", { sessionKey });
    expect(total).toMatchObject({ totalItems: expect.any(Number), totalLocations: expect.any(Number), totalTags: expect.any(Number) });

    const byLocation = await list("homebox_get_statistics", { by: "location" });
    const byTag = await list("homebox_get_statistics", { by: "tag" });
    if (seededItemId) {
      expect(total).toMatchObject({ totalItems: 1 });
      expect(byLocation).toContainEqual(expect.objectContaining({ name: SEED.location }));
      expect(byTag).toContainEqual(expect.objectContaining({ name: SEED.tag }));
    }

    const prices = await call("homebox_get_statistics", { sessionKey, by: "purchase_price", start: "2020-01-01", end: "2020-12-31" });
    expect(prices).toMatchObject({ start: expect.stringContaining("2020-01-01"), end: expect.stringContaining("2020-12-31") });
  });

  async function login(): Promise<string> {
    const session = await call("homebox_login", { username: access.login, password: access.password });
    expect(session.sessionKey).toEqual(expect.stringMatching(/.{10,}/));
    return session.sessionKey as string;
  }

  async function seed(): Promise<string> {
    const created = await call("homebox_create_item", {
      sessionKey,
      name: SEED.item,
      locationName: SEED.location,
      labels: [SEED.tag],
      // The statistics by location and tag leave out what has no price.
      purchasePrice: 10,
      createMissingTags: true,
      customFields: { [SEED.field]: SEED.value },
    });
    expect(created.errors).toBeUndefined();
    const itemId = created.itemId as string;
    await call("homebox_create_maintenance_entry", { sessionKey, itemId, name: SEED.doneService, completedDate: "2020-06-15" });
    await call("homebox_create_maintenance_entry", { sessionKey, itemId, name: SEED.plannedService, scheduledDate: "2099-01-01" });
    return itemId;
  }

  async function call(name: string, args: JsonRecord): Promise<JsonRecord> {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    if (result.isError) {
      const text = result.content.map((content) => (content.type === "text" ? content.text : "")).join("\n");
      throw new Error(`${name} failed: ${text}`);
    }
    return result.structuredContent ?? {};
  }

  /** Lists of Homebox come as a plain array (`data`) or as a page (`items`). */
  async function list(name: string, args: JsonRecord = {}): Promise<JsonRecord[]> {
    const result = await call(name, { sessionKey, ...args });
    const entries = result.data ?? result.items;
    if (!Array.isArray(entries)) throw new Error(`${name} returned no list: ${JSON.stringify(result)}`);
    return entries as JsonRecord[];
  }
});

function ids(entries: JsonRecord[]): string[] {
  return entries.map((entry) => String(entry.id)).sort();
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

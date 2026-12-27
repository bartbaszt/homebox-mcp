import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startServer, type StartedServer } from "../../src/server.js";
import { startFakeHomebox, type FakeHomebox } from "../support/fake-homebox.js";

/** Tools that Homebox serves per user or without a login, so a collection has no meaning for them. */
const TOOLS_WITHOUT_COLLECTION = [
  "homebox_accept_collection_invitation",
  "homebox_change_password",
  "homebox_create_api_key",
  "homebox_create_collection",
  "homebox_create_qr_code",
  "homebox_delete_api_key",
  "homebox_delete_user_self",
  "homebox_forgot_password",
  "homebox_get_user_self",
  "homebox_get_user_settings",
  "homebox_list_api_keys",
  "homebox_list_collections",
  "homebox_list_currencies",
  "homebox_login",
  "homebox_logout",
  "homebox_refresh_session",
  "homebox_register_token",
  "homebox_register_user",
  "homebox_reset_password",
  "homebox_revoke_all_tokens",
  "homebox_revoke_token",
  "homebox_search_from_barcode",
  "homebox_status",
  "homebox_update_user_self",
  "homebox_update_user_settings",
];

let homebox: FakeHomebox;
let server: StartedServer;
let mcp: Client;
let cabin: string;

beforeEach(async () => {
  homebox = await startFakeHomebox();
  cabin = homebox.addCollection("Cabin");
  server = await startServer({ homeboxBaseUrl: homebox.url, host: "127.0.0.1", port: 0, mcpPath: "/mcp", timeoutMs: 5_000, maxUploadBytes: 1024, maxDownloadBytes: 1024, toolProfile: "full" });
  mcp = new Client({ name: "collections-test", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));
});

afterEach(async () => {
  await mcp.close();
  await server.close();
  await homebox.close();
});

const call = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
  (await mcp.callTool({ name, arguments: { token: "Bearer token", ...args } })) as CallToolResult;
const sentCollections = (): unknown[] => [...new Set(homebox.requests.map((request) => request.headers["x-tenant"]))];
const names = (entities: Array<{ name: string }>): string[] => entities.map((entity) => entity.name);

describe("collection scope", () => {
  it("lists only the items of the requested collection", async () => {
    await call("homebox_create_item", { name: "Drill" });
    await call("homebox_create_item", { collectionId: cabin, name: "Axe" });

    const [fallback, scoped] = [await call("homebox_list_items", {}), await call("homebox_list_items", { collectionId: cabin })];

    expect(fallback.structuredContent).toMatchObject({ total: 1, items: [{ name: "Drill" }] });
    expect(scoped.structuredContent).toMatchObject({ total: 1, items: [{ name: "Axe" }] });
  });

  it("sends no collection header when collectionId is omitted", async () => {
    await call("homebox_create_item", { name: "Drill", notes: "n", locationName: "Garage" });

    expect(names(homebox.items())).toEqual(["Drill"]);
    expect(sentCollections()).toEqual([undefined]);
  });

  it("keeps every step of an item workflow in the requested collection", async () => {
    const result = await call("homebox_create_item", {
      collectionId: cabin,
      name: "Axe",
      notes: "n",
      labels: ["tools"],
      createMissingTags: true,
      locationName: "Shed/Wall",
    });

    expect(result.structuredContent).not.toHaveProperty("errors");
    expect(homebox.items(cabin)).toMatchObject([{ name: "Axe", notes: "n", parent: { name: "Wall" }, tags: [{ name: "tools" }] }]);
    expect(names(homebox.locations(cabin))).toEqual(["Shed", "Wall"]);
    expect([...homebox.items(), ...homebox.locations()]).toEqual([]);
    expect(sentCollections()).toEqual([cabin]);
  });

  it("matches a bulk import only against the requested collection", async () => {
    const items = [{ name: "Axe", externalAssetId: "AE-1", orderId: "O-1" }];
    await call("homebox_upsert_items_bulk", { items });
    homebox.requests.length = 0;

    const first = await call("homebox_upsert_items_bulk", { collectionId: cabin, items });
    const second = await call("homebox_upsert_items_bulk", { collectionId: cabin, items });

    expect(first.structuredContent).toMatchObject({ created: [{ index: 0 }], updated: [], errors: [] });
    expect(second.structuredContent).toMatchObject({ created: [], updated: [{ matchedBy: "externalAssetId" }], errors: [] });
    expect([names(homebox.items()), names(homebox.items(cabin))]).toEqual([["Axe"], ["Axe"]]);
    expect(sentCollections()).toEqual([cabin]);
  });

  it("uploads attachments and sends generic requests to the requested collection", async () => {
    await call("homebox_create_item", { collectionId: cabin, name: "Axe" });
    const itemId = homebox.items(cabin)[0]?.id;

    const upload = await call("homebox_upload_attachment", { collectionId: cabin, itemId, fileName: "a.txt", base64: "aGVsbG8=" });
    const generic = await call("homebox_api_request", { collectionId: cabin, path: "/api/v1/groups" });

    expect(upload.isError).not.toBe(true);
    expect(homebox.items(cabin)[0]?.attachments).toHaveLength(1);
    expect(generic.structuredContent).toMatchObject({ id: cabin });
    expect(sentCollections()).toEqual([cabin]);
  });

  it("keeps parallel calls for different collections apart", async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        call("homebox_create_item", { ...(index % 2 ? { collectionId: cabin } : {}), name: index % 2 ? "Axe" : "Drill", notes: "n" })),
    );

    expect(names(homebox.items())).toEqual(Array(5).fill("Drill"));
    expect(names(homebox.items(cabin))).toEqual(Array(5).fill("Axe"));
  });

  it("deletes the requested collection and not the default one", async () => {
    const result = await call("homebox_delete_collection", { collectionId: cabin, confirm: true });

    expect(result.isError).not.toBe(true);
    const left = await call("homebox_list_collections", {});
    expect(left.structuredContent).toMatchObject({ data: [{ id: homebox.defaultCollectionId }] });
  });
});

describe("collection errors", () => {
  it("rejects a collectionId that is not a UUID before calling Homebox", async () => {
    const result = await call("homebox_list_items", { collectionId: "Cabin" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("collectionId must be a collection UUID. Get it from homebox_list_collections.");
    expect(homebox.requests).toEqual([]);
  });

  it("names the collection that Homebox refuses", async () => {
    const foreign = randomUUID();
    const result = await call("homebox_list_items", { collectionId: foreign });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(`Homebox denied access to collection ${foreign} (403). Check the collection ID.`);
  });
});

it("offers collectionId on every tool that works on collection data", async () => {
  const { tools } = await mcp.listTools();
  const without = tools.filter((tool) => !("collectionId" in (tool.inputSchema.properties ?? {}))).map((tool) => tool.name);

  expect(without.sort()).toEqual(TOOLS_WITHOUT_COLLECTION);
});

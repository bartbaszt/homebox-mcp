import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import { startServer, type StartedServer } from "../../src/server.js";
import { startFakeHomebox, type FakeEntity } from "../support/fake-homebox.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("PNGDATA")]);
const OTHER_PNG = Buffer.concat([PNG, Buffer.from("OTHER")]);

let homebox: MockHomeboxServer;
let server: StartedServer;
let mcp: Client;

afterEach(async () => {
  await mcp.close();
  await server.close();
  await homebox.close();
});

// One tool now covers several former tools, so each parameter must still reach the right Homebox endpoint.
describe("tools that choose a Homebox endpoint from their parameters", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["homebox_list_items", {}, "/api/v1/entities"],
    ["homebox_list_items", { hasPhoto: true }, "/api/v1/entities?onlyWithPhoto=true"],
    ["homebox_list_items", { hasPhoto: false }, "/api/v1/entities?onlyWithoutPhoto=true"],
    ["homebox_list_items", { assetId: "000-042" }, "/api/v1/assets/000-042"],
    ["homebox_list_custom_fields", {}, "/api/v1/entities/fields"],
    ["homebox_list_custom_fields", { field: "Order ID" }, "/api/v1/entities/fields/values?field=Order+ID"],
    ["homebox_list_maintenance", {}, "/api/v1/maintenance?status=both"],
    ["homebox_list_maintenance", { itemId: "item-1", status: "scheduled" }, "/api/v1/entities/item-1/maintenance?status=scheduled"],
    ["homebox_get_statistics", {}, "/api/v1/groups/statistics"],
    ["homebox_get_statistics", { by: "location" }, "/api/v1/groups/statistics/locations"],
    ["homebox_get_statistics", { by: "tag" }, "/api/v1/groups/statistics/tags"],
    ["homebox_get_statistics", { by: "purchase_price", start: "2026-01-01", end: "2026-12-31" }, "/api/v1/groups/statistics/purchase-price?start=2026-01-01&end=2026-12-31"],
    ["homebox_export_inventory_csv", {}, "/api/v1/entities/export"],
    ["homebox_export_inventory_csv", { report: "bill_of_materials" }, "/api/v1/reporting/bill-of-materials"],
    ["homebox_search_from_barcode", { barcode: "5901234123457" }, "/api/v1/products/search-from-barcode?productEAN=5901234123457"],
    ["homebox_run_inventory_action", { action: "create_missing_thumbnails" }, "/api/v1/actions/create-missing-thumbnails"],
    ["homebox_run_inventory_action", { action: "ensure_asset_ids" }, "/api/v1/actions/ensure-asset-ids"],
    ["homebox_run_inventory_action", { action: "ensure_import_refs" }, "/api/v1/actions/ensure-import-refs"],
    ["homebox_run_inventory_action", { action: "set_primary_photos" }, "/api/v1/actions/set-primary-photos"],
  ])("%s with %j calls %s", async (name, args, expected) => {
    await connect(await startMockHomebox((_req, res) => json(res, 200, [])));

    const result = await call(name, args);

    expect(result.isError, text(result)).not.toBe(true);
    expect(homebox.requests.map(({ path, query }) => `${path}${query.size > 0 ? `?${query}` : ""}`)).toEqual([expected]);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["homebox_list_items", { assetId: "000-042", q: "drill", hasPhoto: true }, /cannot be combined with: q, hasPhoto/],
    ["homebox_get_statistics", { by: "tag", start: "2026-01-01" }, /only with by=purchase_price/],
    ["homebox_get_statistics", { by: "purchase_price", start: "2026-01-01T00:00:00Z" }, /YYYY-MM-DD/],
    ["homebox_create_maintenance_entry", { itemId: "item-1", name: "Oil" }, /Provide scheduledDate, completedDate or both/],
    ["homebox_update_tag", { tagId: "tag-1" }, /at least one field to change/],
    ["homebox_set_primary_photo", { itemId: "item-1" }, /exactly one photo source/],
    ["homebox_set_primary_photo", { itemId: "item-1", attachmentId: "photo-1", filePath: "photo.png" }, /exactly one photo source/],
  ])("%s rejects %j before it calls Homebox", async (name, args, message) => {
    await connect(await startMockHomebox((_req, res) => json(res, 200, [])));

    const result = await call(name, args);

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(message);
    expect(homebox.requests).toEqual([]);
  });
});

describe("homebox_set_primary_photo", () => {
  it("switches between photos without uploading or deleting any of them", async () => {
    const { itemId, photos } = await itemWithPhotos();
    const [first, second] = photos();
    homebox.requests.length = 0;

    const byId = await call("homebox_set_primary_photo", { itemId, attachmentId: first?.id });
    expect(byId.structuredContent).toMatchObject({ reused: true, primaryAttachmentId: first?.id, previousPrimaryAttachmentIds: [second?.id] });

    const byContent = await call("homebox_set_primary_photo", { itemId, fileName: "renamed.png", base64: OTHER_PNG.toString("base64") });
    expect(byContent.structuredContent).toMatchObject({ reused: true, primaryAttachmentId: second?.id, previousPrimaryAttachmentIds: [first?.id] });

    expect(photos()).toMatchObject([{ id: first?.id, primary: false }, { id: second?.id, primary: true }]);
    expect(homebox.requests.filter(({ method }) => method === "POST" || method === "DELETE")).toEqual([]);
  });

  it("rejects an attachment that is missing or is not a photo", async () => {
    const { itemId, photos } = await itemWithPhotos();
    await call("homebox_upload_attachment", { itemId, fileName: "receipt.txt", base64: Buffer.from("receipt").toString("base64") });
    const receipt = photos()[2];

    expect((await call("homebox_set_primary_photo", { itemId, attachmentId: "missing" })).isError).toBe(true);
    expect((await call("homebox_set_primary_photo", { itemId, attachmentId: receipt?.id })).isError).toBe(true);
    expect(photos().map(({ primary }) => primary)).toEqual([false, true, false]);
  });
});

describe("customFields of homebox_update_item", () => {
  it("adds, changes and removes fields and keeps the others", async () => {
    const fake = await connect(await startFakeHomebox());
    fake.addItem({
      name: "Drill",
      fields: [
        { id: "f1", type: "text", name: "Colour", textValue: "red" },
        { id: "f2", type: "number", name: "Voltage", numberValue: 12 },
        { id: "f3", type: "text", name: "Shelf", textValue: "A" },
        { id: "f4", type: "text", name: "Owner", textValue: "Ann" },
      ],
    });

    const result = await call("homebox_update_item", { itemId: fake.items()[0]?.id, patch: { customFields: { Colour: "blue", Voltage: 18, Shelf: null, Chuck: 13 } } });

    expect(result.isError, text(result)).not.toBe(true);
    expect(fake.items()[0]?.fields).toHaveLength(4);
    expect(fake.items()[0]?.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "f1", type: "text", name: "Colour", textValue: "blue" }),
      expect.objectContaining({ id: "f2", type: "number", name: "Voltage", numberValue: 18 }),
      expect.objectContaining({ type: "text", name: "Chuck", textValue: "13" }),
      expect.objectContaining({ id: "f4", name: "Owner", textValue: "Ann" }),
    ]));
  });
});

async function connect<T extends MockHomeboxServer>(target: T): Promise<T> {
  homebox = target;
  server = await startServer({
    homeboxBaseUrl: target.url,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    timeoutMs: 5_000,
    maxUploadBytes: 1024,
    maxDownloadBytes: 1024,
    toolProfile: "extended",
  });
  mcp = new Client({ name: "merged-tools-test", version: "0.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));
  return target;
}

async function itemWithPhotos(): Promise<{ itemId: string; photos: () => FakeEntity["attachments"] }> {
  const fake = await connect(await startFakeHomebox());
  fake.addItem({ name: "Drill" });
  const itemId = fake.items()[0]?.id as string;
  for (const [fileName, content] of [["first.png", PNG], ["second.png", OTHER_PNG]] as const) {
    await call("homebox_set_primary_photo", { itemId, fileName, base64: content.toString("base64") });
  }
  return { itemId, photos: () => fake.items()[0]?.attachments ?? [] };
}

async function call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await mcp.callTool({ name, arguments: { token: "Bearer token", ...args } })) as CallToolResult;
}

function text(result: CallToolResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

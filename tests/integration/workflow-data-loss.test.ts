import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";
import { startServer } from "../../src/server.js";
import { createItemFull, findOrCreateLocation, upsertItemsBulk, type BulkUpsertInput } from "../../src/workflows.js";
import { startFakeHomebox, type FakeEntity, type FakeHomebox } from "../support/fake-homebox.js";

const PRIVATE_PHOTO_URL = "http://127.0.0.1:1/photo.png";

let homebox: FakeHomebox;
let client: HomeboxClient;

beforeEach(async () => {
  homebox = await startFakeHomebox();
  client = new HomeboxClient(homebox.url, 5_000, 1024, 1024);
});

afterEach(async () => {
  await homebox.close();
});

const upsert = (items: BulkUpsertInput["items"], options: Partial<BulkUpsertInput> = {}) => upsertItemsBulk(client, "token", { items, ...options });
const field = (entity: FakeEntity, name: string): unknown => entity.fields.find((candidate) => candidate.name === name)?.textValue;
const stored = (): string[] =>
  homebox.items().map((entity) => [entity.name, field(entity, "External Asset ID") ?? "-", field(entity, "Order ID") ?? "-"].join("|")).sort();
const writes = (): string[] => homebox.requests.filter((request) => request.method !== "GET").map((request) => request.method);

describe("bulk upsert matching", () => {
  it("keeps the products of one order apart and updates each of them on a second import", async () => {
    const items = [
      { name: "USB cable", externalAssetId: "AE-1", orderId: "O-1", notes: "first" },
      { name: "Soldering iron", externalAssetId: "AE-2", orderId: "O-1" },
      { name: "USB cable", externalAssetId: "AE-3", orderId: "O-2" },
    ];
    const expected = ["Soldering iron|AE-2|O-1", "USB cable|AE-1|O-1", "USB cable|AE-3|O-2"];

    const first = await upsert(items);
    expect(first).toMatchObject({ errors: [], updated: [] });
    expect(first.created).toHaveLength(3);
    expect(stored()).toEqual(expected);

    const second = await upsert(items);
    expect(second).toMatchObject({ errors: [], created: [] });
    expect(second.updated).toHaveLength(3);
    expect(stored()).toEqual(expected);
  });

  it("matches products without an external ID by order and name", async () => {
    const items = [{ name: "USB cable", orderId: "O-1" }, { name: "Soldering iron", orderId: "O-1" }, { name: "USB cable", orderId: "O-2" }];
    const expected = ["Soldering iron|-|O-1", "USB cable|-|O-1", "USB cable|-|O-2"];

    await upsert(items);
    expect(stored()).toEqual(expected);

    const second = await upsert(items);
    expect(second).toMatchObject({ errors: [], created: [], updated: [{ matchedBy: "orderId" }, { matchedBy: "orderId" }, { matchedBy: "orderId" }] });
    expect(stored()).toEqual(expected);
  });

  it.each([["orderId"], ["name"]] as const)("never overwrites an item with another external ID when dedupeBy is %s", async (dedupeKey) => {
    await upsert([{ name: "USB cable", externalAssetId: "AE-1", orderId: "O-1" }]);
    const result = await upsert([{ name: "USB cable", externalAssetId: "AE-2", orderId: "O-1" }], { dedupeBy: [dedupeKey] });

    expect(result).toMatchObject({ errors: [], updated: [] });
    expect(stored()).toEqual(["USB cable|AE-1|O-1", "USB cable|AE-2|O-1"]);
  });

  it("adopts an item without identifiers by name and stores the identifiers on it", async () => {
    await createItemFull(client, "token", { name: "Drill", notes: "added by hand" });
    const result = await upsert([{ name: "drill", externalAssetId: "AE-1", orderId: "O-1" }]);

    expect(result).toMatchObject({ errors: [], created: [], updated: [{ matchedBy: "name" }] });
    expect(stored()).toEqual(["drill|AE-1|O-1"]);
    expect(homebox.items()[0]?.notes).toBe("added by hand");
  });

  it.each([
    ["an external ID", { externalAssetId: "AE-1" }, {}],
    ["an order ID", { orderId: "O-1" }, {}],
    ["an external ID that an entry with an order ID lacks", { externalAssetId: "AE-1" }, { orderId: "O-2" }],
    ["an order ID that an entry with an external ID lacks", { orderId: "O-1" }, { externalAssetId: "AE-2" }],
  ])("does not match by name an item with %s", async (_name, existing, entry) => {
    await upsert([{ name: "USB cable", notes: "original", ...existing }]);
    const original = homebox.items()[0];

    const first = await upsert([{ name: "USB cable", notes: "imported", ...entry }]);
    expect(first).toMatchObject({ errors: [], updated: [], created: [{ warnings: [expect.stringContaining(original?.id ?? "missing")] }] });
    expect(homebox.items()[0]).toEqual(original);

    const second = await upsert([{ name: "USB cable", notes: "again", ...entry }]);
    expect(second).toMatchObject({ errors: [], created: [], updated: [{ itemId: homebox.items()[1]?.id }] });
    expect(homebox.items().map((item) => item.notes)).toEqual(["original", "again"]);
  });

  it("matches by name and order ID an item that also has an external ID", async () => {
    await upsert([{ name: "USB cable", externalAssetId: "AE-1", orderId: "O-1" }]);
    const result = await upsert([{ name: "USB cable", orderId: "O-1" }], { dedupeBy: ["name"] });

    expect(result).toMatchObject({ errors: [], created: [], updated: [{ matchedBy: "name" }] });
    expect(stored()).toEqual(["USB cable|AE-1|O-1"]);
  });

  it("finds an item by name behind many other search results", async () => {
    for (let index = 0; index < 600; index += 1) homebox.addItem({ name: `Adapter for cable ${index}` });
    homebox.addItem({ name: "Cable" });
    const result = await upsert([{ name: "Cable" }]);

    expect(result).toMatchObject({ errors: [], created: [], updated: [{ matchedBy: "name" }] });
    expect(homebox.items()).toHaveLength(601);
  });

  it("finds an item of an order with more products than one page of results", async () => {
    const fields = [{ type: "text", name: "Order ID", textValue: "O-1" }];
    for (let index = 0; index < 600; index += 1) homebox.addItem({ name: `Part ${index}`, fields });
    homebox.addItem({ name: "Screw", fields });
    const result = await upsert([{ name: "Screw", orderId: "O-1" }], { dedupeBy: ["orderId"] });

    expect(result).toMatchObject({ errors: [], created: [], updated: [{ matchedBy: "orderId" }] });
    expect(homebox.items()).toHaveLength(601);
  });

  it.each([["27\" monitor 4K"], ["#5 wrench"], ["#12"], ["Shelf \"Big\" oak"], ["\""]])("finds the item %s although Homebox gives these characters a meaning in a search", async (name) => {
    await upsert([{ name }]);
    const result = await upsert([{ name }]);

    expect(result).toMatchObject({ errors: [], created: [], updated: [{ matchedBy: "name" }] });
    expect(homebox.items()).toHaveLength(1);
  });

  it("warns when an order ID is already used by an item with another name", async () => {
    await upsert([{ name: "USB cable", orderId: "O-1" }]);
    const result = await upsert([{ name: "USB-C cable", orderId: "O-1" }]);

    expect(result.created).toMatchObject([{ warnings: [expect.stringContaining("Order ID 'O-1' is also used by 'USB cable'")] }]);
    expect(stored()).toEqual(["USB cable|-|O-1", "USB-C cable|-|O-1"]);
  });

  it.each([[true], [false]])("rejects an entry that repeats an earlier entry of the same call (dryRun=%s)", async (dryRun) => {
    const result = await upsert([{ name: "Drill", externalAssetId: "AE-1" }, { name: "Drill, black", externalAssetId: "AE-1" }], { dryRun });

    expect(result.created).toHaveLength(1);
    expect(result.errors).toMatchObject([{ index: 1, error: { kind: "validation", message: expect.stringContaining("same item as entry 0") as string } }]);
    expect(stored()).toEqual(dryRun ? [] : ["Drill|AE-1|-"]);
    if (dryRun) expect(writes()).toEqual([]);
  });
});

describe("tags of a repeated bulk import", () => {
  const KEPT = "None of the labels exists, so the item keeps its current tags.";

  beforeEach(async () => {
    await createItemFull(client, "token", { name: "Drill", labels: ["Old", "Tool"], createMissingTags: true });
  });

  it.each<[string, BulkUpsertInput["tagMode"], Partial<BulkUpsertInput["items"][number]>, string[], boolean]>([
    ["clears them for an empty labels list", "replace", { labels: [] }, [], false],
    ["clears them for an empty tagIds list", "replace", { tagIds: [] }, [], false],
    ["keeps them without labels and tagIds", "replace", {}, ["Old", "Tool"], false],
    ["keeps them when no label exists", "replace", { labels: ["Toool"] }, ["Old", "Tool"], true],
    ["sets the labels that exist", "replace", { labels: ["Tool", "Toool"] }, ["Tool"], false],
    ["keeps them for an empty labels list when it merges", "merge", { labels: [] }, ["Old", "Tool"], false],
  ])("%s (tagMode=%s)", async (_case, tagMode, entry, expected, warned) => {
    const result = await upsert([{ name: "Drill", ...entry }], { tagMode });

    expect(result).toMatchObject({ errors: [], created: [], updated: [{ matchedBy: "name" }] });
    expect(homebox.items()[0]?.tags.map(({ name }) => name)).toEqual(expected);
    expect(JSON.stringify(result.updated).includes(KEPT)).toBe(warned);
  });

  it("does not say in a dry run that labels are missing when it would create them", async () => {
    const result = await upsert([{ name: "Drill", labels: ["New"] }], { tagMode: "replace", createMissingTags: true, dryRun: true });

    expect(result.errors).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(KEPT);
  });
});

describe("item creation that fails half-way", () => {
  it("returns the item ID and the failed stage when the details cannot be saved", async () => {
    homebox.failNext("PUT", /\/entities\//);
    const result = await createItemFull(client, "token", { name: "Drill", notes: "n", orderId: "O-1" });

    expect(result.itemId).toBe(homebox.items()[0]?.id);
    expect(result.errors).toMatchObject([{ stage: "details", error: { kind: "homebox", status: 500 } }]);
    expect(homebox.items()).toHaveLength(1);
  });

  it("returns the item ID and saved details when only the photo fails", async () => {
    const result = await createItemFull(client, "token", { name: "Drill", notes: "n", photoUrl: PRIVATE_PHOTO_URL });

    expect(result.itemId).toBe(homebox.items()[0]?.id);
    expect(result.errors).toMatchObject([{ stage: "photo" }]);
    expect(homebox.items()[0]?.notes).toBe("n");
  });

  it("still fails when Homebox rejects the item itself", async () => {
    homebox.failNext("POST", /\/entities$/);

    await expect(createItemFull(client, "token", { name: "Drill" })).rejects.toMatchObject({ kind: "homebox", status: 500 });
    expect(homebox.items()).toEqual([]);
  });

  it("completes the same item when a failed bulk import is repeated", async () => {
    const items = [{ name: "Drill", externalAssetId: "AE-1", orderId: "O-1" }];
    homebox.failNext("PUT", /\/entities\//);

    const first = await upsert(items);
    const itemId = homebox.items()[0]?.id;
    expect(first).toMatchObject({ created: [{ itemId }], errors: [{ stage: "details", itemId }] });

    const second = await upsert(items);
    expect(second).toMatchObject({ created: [], errors: [], updated: [{ itemId, matchedBy: "name" }] });
    expect(stored()).toEqual(["Drill|AE-1|O-1"]);
  });

  it("saves the fields that Homebox does not accept on create", async () => {
    await createItemFull(client, "token", { name: "Drill", insured: true, archived: true, assetId: "000-777" });

    expect(homebox.items()[0]).toMatchObject({ insured: true, archived: true, assetId: "000-777" });
  });
});

describe("workflow tool messages", () => {
  it("names the created item and warns against creating it again", async () => {
    const server = await startServer({ homeboxBaseUrl: homebox.url, host: "127.0.0.1", port: 0, mcpPath: "/mcp", timeoutMs: 5_000, maxUploadBytes: 1024, maxDownloadBytes: 1024 });
    const mcp = new Client({ name: "workflow-data-loss-test", version: "1.0.0" });
    try {
      await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));
      homebox.failNext("PUT", /\/entities\//);
      const partial = await mcp.callTool({ name: "homebox_create_item", arguments: { token: "Bearer token", name: "Drill", notes: "n" } });
      const itemId = homebox.items()[0]?.id;
      expect(partial.structuredContent).toMatchObject({ itemId, errors: [{ stage: "details" }] });
      expect(partial.content).toMatchObject([{ text: expect.stringMatching(new RegExp(`Item ${itemId} was created but is incomplete.*Do not create it again`)) as string }]);

      homebox.failNext("PUT", /\/entities\//);
      const bulk = await mcp.callTool({ name: "homebox_upsert_items_bulk", arguments: { token: "Bearer token", items: [{ name: "Saw", notes: "n" }] } });
      expect(bulk.content).toMatchObject([{ text: expect.stringContaining("Bulk item upsert finished with errors: 1 error(s), 1 created, 0 updated") as string }]);
    } finally {
      await mcp.close();
      await server.close();
    }
  });
});

describe("location creation", () => {
  it("creates real locations and finds them again", async () => {
    const first = await findOrCreateLocation(client, "token", { locationName: "House/Garage", createMissing: true });
    const second = await findOrCreateLocation(client, "token", { locationName: "House/Garage", createMissing: true });

    expect(second).toMatchObject({ created: false, locationId: first.locationId });
    expect(homebox.locations().map((location) => [location.name, location.parent?.name])).toEqual([["House", undefined], ["Garage", "House"]]);
    expect(homebox.items()).toEqual([]);
  });

  it("puts every item of an import into one new location", async () => {
    await upsert([{ name: "Drill" }, { name: "Saw" }], { locationName: "Workshop" });

    expect(homebox.locations()).toHaveLength(1);
    expect(homebox.items().map((item) => item.parent?.name)).toEqual(["Workshop", "Workshop"]);
  });

  it("explains what to do when the collection has no location entity type", async () => {
    homebox.entityTypes.splice(1, 1);

    await expect(client.createLocation("token", { name: "Garage" })).rejects.toThrow(/no location entity type\. Create a location type in Homebox/);
  });
});

import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { e2eDisposableEnabled, testAccess, type TestAccess } from "../support/e2e-access.js";

const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface Entry {
  id: string;
  itemId: string;
  name: string;
}

interface ToolData {
  [key: string]: unknown;
  id: string;
  itemId: string;
  locationId: string;
  sessionKey: string;
  items: Entry[];
  data: Entry[];
  created: Entry[];
  updated: Entry[];
}

/** Leaves data behind on purpose, so it runs only against a disposable Homebox (HOMEBOX_E2E_URL). */
describe.skipIf(!e2eDisposableEnabled)("item workflows on a disposable Homebox", () => {
  let started: StartedServer;
  let client: Client;
  let access: TestAccess;
  let sessionKey: string;
  let cabin: string;

  const callRaw = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
    (await client.callTool({ name, arguments: { sessionKey, ...args } })) as CallToolResult;
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolData> => {
    const result = await callRaw(name, args);
    if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
    return result.structuredContent as ToolData;
  };
  const itemNames = async (collectionId?: string): Promise<string[]> =>
    (await call("homebox_list_items", { collectionId, pageSize: 100 })).items.map((item) => item.name).sort();
  const locationsNamed = async (name: string, collectionId?: string): Promise<unknown[]> =>
    (await call("homebox_list_locations", { collectionId })).items.filter((location) => location.name === name);

  beforeAll(async () => {
    access = await testAccess();
    started = await startServer({
      homeboxBaseUrl: access.url,
      host: "127.0.0.1",
      port: 0,
      mcpPath: "/mcp",
      apiToken: "e2e-mcp-token",
      toolProfile: "full",
      timeoutMs: 30_000,
      maxUploadBytes: 10 * 1024 * 1024,
      maxDownloadBytes: 10 * 1024 * 1024,
    });
    client = new Client({ name: "homebox-mcp-workflow-e2e", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: "Bearer e2e-mcp-token" } },
    }));
    sessionKey = (await call("homebox_login", { username: access.login, password: access.password })).sessionKey;
    cabin = (await call("homebox_create_collection", { name: "Cabin" })).id;
  });

  afterAll(async () => {
    await client?.close();
    await started?.close();
  });

  it("creates locations that Homebox lists as locations and reuses them", async () => {
    const name = `Attic ${randomUUID()}`;
    const first = await call("homebox_resolve_location", { locationName: name, createMissing: true });
    const second = await call("homebox_resolve_location", { locationName: name, createMissing: true });

    expect(second.locationId).toBe(first.locationId);
    expect(await locationsNamed(name)).toHaveLength(1);
    expect(await itemNames()).not.toContain(name);
  });

  it("keeps a workflow with location, tag, details and photo in the requested collection", async () => {
    const before = await itemNames();
    expect(await itemNames(cabin)).toEqual([]);

    const created = await call("homebox_create_item", {
      collectionId: cabin,
      name: "Axe",
      notes: "sharp",
      insured: true,
      purchaseTime: "2026-01-02",
      labels: ["cabin-tools"],
      createMissingTags: true,
      locationName: "Shed/Wall",
    });
    await call("homebox_set_primary_photo", { collectionId: cabin, itemId: created.itemId, base64: PIXEL_PNG, fileName: "axe.png", contentType: "image/png" });

    expect(created).not.toHaveProperty("errors");
    const item = await call("homebox_get_item", { collectionId: cabin, itemId: created.itemId });
    expect(item).toMatchObject({ name: "Axe", notes: "sharp", insured: true, parent: { name: "Wall" }, tags: [{ name: "cabin-tools" }] });
    expect(item.purchaseDate).toContain("2026-01-02");
    expect(item.attachments).toMatchObject([{ primary: true }]);
    expect(await locationsNamed("Shed", cabin)).toHaveLength(1);

    expect(await itemNames(cabin)).toEqual(["Axe"]);
    expect(await itemNames()).toEqual(before);
    expect(await locationsNamed("Shed")).toEqual([]);
    expect((await callRaw("homebox_get_item", { itemId: created.itemId })).isError).toBe(true);
  });

  it("keeps one titled photo when the same primary photo is set repeatedly", async () => {
    const { itemId } = await call("homebox_create_item", { name: "Camera" });
    for (let round = 0; round < 3; round += 1) {
      await call("homebox_set_primary_photo", { itemId, base64: PIXEL_PNG, fileName: "camera.png", contentType: "image/png" });
    }

    const item = await call("homebox_get_item", { itemId });
    expect(item.attachments).toMatchObject([{ title: "camera.png", type: "photo", primary: true }]);
  });

  it("imports several products of one order without overwriting any of them", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Import" })).id;
    const items = [
      { name: "USB cable", externalAssetId: "AE-1", orderId: "O-1" },
      { name: "Soldering iron", externalAssetId: "AE-2", orderId: "O-1" },
      { name: "USB cable", externalAssetId: "AE-3", orderId: "O-2" },
    ];
    const first = await call("homebox_upsert_items_bulk", { collectionId, items });
    const second = await call("homebox_upsert_items_bulk", { collectionId, items });

    expect(first).toMatchObject({ updated: [], errors: [] });
    expect(first.created).toHaveLength(3);
    expect(second).toMatchObject({ created: [], errors: [] });
    expect(second.updated.map((entry) => entry.itemId)).toEqual(first.created.map((entry) => entry.itemId));
    expect(await itemNames(collectionId)).toEqual(["Soldering iron", "USB cable", "USB cable"]);
  });

  it("does not overwrite an item with an external ID when an entry has only its name", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Names" })).id;
    await call("homebox_upsert_items_bulk", { collectionId, items: [{ name: "Lamp", externalAssetId: "AE-1" }] });
    const first = await call("homebox_upsert_items_bulk", { collectionId, items: [{ name: "Lamp" }] });
    const second = await call("homebox_upsert_items_bulk", { collectionId, items: [{ name: "Lamp" }] });

    expect(first).toMatchObject({ updated: [], errors: [], created: [{ warnings: [expect.stringContaining("AE-1")] }] });
    expect(second).toMatchObject({ created: [], errors: [], updated: [{ itemId: first.created[0]?.itemId, matchedBy: "name" }] });
    expect(await itemNames(collectionId)).toEqual(["Lamp", "Lamp"]);
  });

  it("finds items again whose names contain search syntax", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Search syntax" })).id;
    const items = ["27\" monitor 4K", "#12", "#5 wrench", "Shelf \"Big\" oak"].map((name) => ({ name }));
    await call("homebox_upsert_items_bulk", { collectionId, items });

    expect(await call("homebox_upsert_items_bulk", { collectionId, items })).toMatchObject({ created: [], errors: [] });
    expect(await itemNames(collectionId)).toHaveLength(items.length);
  });

  it("creates a tag and a nested location once for all entries of an import", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Shared" })).id;
    const result = await call("homebox_upsert_items_bulk", {
      collectionId,
      createMissingTags: true,
      items: ["Drill", "Saw", "Hammer"].map((name) => ({ name, labels: ["shared-tag"], locationName: "Barn/Bench" })),
    });

    expect(result.errors).toEqual([]);
    expect(await locationsNamed("Barn", collectionId)).toHaveLength(1);
    expect(await locationsNamed("Bench", collectionId)).toHaveLength(1);
    expect((await call("homebox_list_tags", { collectionId })).data.filter((tag) => tag.name === "shared-tag")).toHaveLength(1);
    for (const { itemId } of result.created) {
      expect(await call("homebox_get_item", { collectionId, itemId })).toMatchObject({ parent: { name: "Bench" }, tags: [{ name: "shared-tag" }] });
    }
  });

  it("reports the created item when Homebox rejects its details", async () => {
    const created = await call("homebox_create_item", { collectionId: cabin, name: "Broken date", purchaseTime: "not-a-date" });

    expect(created).toMatchObject({ itemId: expect.any(String), errors: [{ stage: "details" }] });
    expect((await itemNames(cabin)).filter((name) => name === "Broken date")).toHaveLength(1);
  });

  it("saves the item fields that Homebox drops on create", async () => {
    const { itemId } = await call("homebox_create_item", { collectionId: cabin, name: "Tent", insured: true, archived: true, assetId: "000-777" });

    expect(await call("homebox_get_item", { collectionId: cabin, itemId })).toMatchObject({ name: "Tent", insured: true, archived: true, assetId: "000-777" });
  });

  it("saves the sale date given as soldTime", async () => {
    const { itemId } = await call("homebox_create_item", { name: "Old phone", soldTime: "2026-01-02" });
    expect((await call("homebox_get_item", { itemId })).soldDate).toContain("2026-01-02");

    await call("homebox_update_item", { itemId, patch: { soldTime: "2026-02-03" } });
    expect((await call("homebox_get_item", { itemId })).soldDate).toContain("2026-02-03");
  });

  it("keeps tags added by hand on a repeated import unless tagMode is replace", async () => {
    const reimport = async (labels: string[], options: Record<string, unknown> = {}): Promise<string[]> => {
      const result = await call("homebox_upsert_items_bulk", { createMissingTags: true, items: [{ name: "Router", externalAssetId: "TAGS-1", labels }], ...options });
      expect(result.errors).toEqual([]);
      const item = await call("homebox_get_item", { itemId: [...result.created, ...result.updated][0]?.itemId });
      return (item.tags as Entry[]).map((tag) => tag.name).sort();
    };

    expect(await reimport(["by-hand"])).toEqual(["by-hand"]);
    expect(await reimport(["network"])).toEqual(["by-hand", "network"]);
    expect(await reimport([])).toEqual(["by-hand", "network"]);
    expect(await reimport(["network"], { tagMode: "replace" })).toEqual(["network"]);
    expect(await reimport(["missing"], { tagMode: "replace", createMissingTags: false })).toEqual(["network"]);
    expect(await reimport([], { tagMode: "replace" })).toEqual([]);
  });

  it("filters locations and finds archived ones", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Places" })).id;
    const { locationId: shelfId } = await call("homebox_resolve_location", { collectionId, locationName: "Garage/Shelf", createMissing: true });
    await call("homebox_create_location", { collectionId, name: "Cellar" });
    await call("homebox_update_item", { collectionId, itemId: shelfId, patch: { archived: true } });
    const garageId = (await call("homebox_list_locations", { collectionId, q: "Garage" })).items[0]?.id;
    const names = async (filters: Record<string, unknown>): Promise<string[]> =>
      (await call("homebox_list_locations", { collectionId, ...filters })).items.map(({ name }) => name).sort();

    expect(await names({})).toEqual(["Cellar", "Garage"]);
    expect(await names({ includeArchived: true })).toEqual(["Cellar", "Garage", "Shelf"]);
    expect(await names({ q: "shelf", includeArchived: true })).toEqual(["Shelf"]);
    expect(await names({ parentIds: [garageId], includeArchived: true })).toEqual(["Shelf"]);
    expect(await names({ page: 2, pageSize: 1 })).toEqual(["Garage"]);
  });

  it("creates an item from a template inside another item with its own location", async () => {
    const template = await call("homebox_create_template", { name: `Battery ${randomUUID()}` });
    const { itemId: parentId } = await call("homebox_create_item", { name: "Camera case", locationName: `Case shelf ${randomUUID()}` });
    const { locationId } = await call("homebox_resolve_location", { locationName: `Charger ${randomUUID()}`, createMissing: true });

    const created = await call("homebox_create_item_from_template", { templateId: template.id, name: "Battery", parentId, locationId });

    expect(await call("homebox_get_item", { itemId: created.id })).toMatchObject({ name: "Battery", parent: { id: parentId }, locationId });
  });

  it("asks before a CSV import, because a known import reference replaces the whole item", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "CSV" })).id;
    const importCsv = (text: string, options: Record<string, unknown> = {}): Promise<CallToolResult> =>
      callRaw("homebox_import_inventory_csv", { collectionId, fileName: "items.csv", base64: Buffer.from(text).toString("base64"), ...options });
    expect((await importCsv("HB.import_ref,HB.name,HB.location,HB.notes\nref-1,Drill,Bench,kept?\n", { confirm: true })).isError).not.toBe(true);
    const [drill] = (await call("homebox_list_items", { collectionId })).items;
    const notes = async (): Promise<unknown> => (await call("homebox_get_item", { collectionId, itemId: drill?.id })).notes;

    expect((await importCsv("HB.import_ref,HB.name,HB.location\nref-1,Drill,Bench\n")).isError).toBe(true);
    expect(await notes()).toBe("kept?");
    expect((await importCsv("HB.import_ref,HB.name,HB.location\nref-1,Drill,Bench\n", { confirm: true })).isError).not.toBe(true);
    expect(await notes()).toBe("");
  });

  it("does not follow a stored external link when external URLs are off", async () => {
    const { itemId } = await call("homebox_create_item", { name: "Manual holder" });
    await call("homebox_create_external_attachment", { itemId, url: "https://example.com/manual", title: "Manual" });
    const [link] = (await call("homebox_get_item", { itemId })).attachments as Entry[];
    const restricted = new HomeboxClient(access.url, 30_000, 1024, 1024, undefined, false, true, 100, 1, 1_000, false);
    const { token } = await restricted.login(access.login, access.password, false);

    await expect(restricted.downloadEntityAttachment(token, itemId, String(link?.id))).rejects.toThrow(/HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false blocks this download/);
  });

  it("makes another photo primary and keeps the previous one", async () => {
    const { itemId } = await call("homebox_create_item", { name: "Radio" });
    const photo = { itemId, fileName: "radio..front.png", contentType: "image/png" };
    const first = await call("homebox_set_primary_photo", { ...photo, base64: PIXEL_PNG });
    const otherPng = Buffer.concat([Buffer.from(PIXEL_PNG, "base64"), Buffer.from("other")]).toString("base64");

    const second = await call("homebox_set_primary_photo", { ...photo, base64: otherPng });
    const primaries = async (): Promise<Record<string, boolean>> => {
      const attachments = (await call("homebox_get_item", { itemId })).attachments as { id: string; primary: boolean }[];
      return Object.fromEntries(attachments.map(({ id, primary }) => [id, primary]));
    };
    const [firstId, secondId] = [String(first.primaryAttachmentId), String(second.primaryAttachmentId)];
    expect(second).toMatchObject({ reused: false, previousPrimaryAttachmentIds: [firstId] });
    expect(await primaries()).toEqual({ [firstId]: false, [secondId]: true });

    expect(await call("homebox_set_primary_photo", { itemId, attachmentId: firstId })).toMatchObject({ reused: true, previousPrimaryAttachmentIds: [secondId] });
    expect(await primaries()).toEqual({ [firstId]: true, [secondId]: false });

    const other = await call("homebox_create_item", { name: "Radio stand" });
    await expect(call("homebox_update_attachment", { itemId: other.itemId, attachmentId: secondId, type: "receipt" })).rejects.toThrow(/has no attachment/);
    await expect(call("homebox_delete_attachment", { itemId: other.itemId, attachmentId: secondId, confirm: true })).rejects.toThrow(/has no attachment/);
    expect(await primaries()).toEqual({ [firstId]: true, [secondId]: false });

    await call("homebox_delete_attachment", { itemId, attachmentId: secondId, confirm: true });
    expect(await primaries()).toEqual({ [firstId]: true });
  });

  it("adds a photo with photoIsPrimary=false without replacing the primary photo", async () => {
    // The download of public photo URLs is replaced, so the test does not depend on another server.
    const download = vi.spyOn(HomeboxClient.prototype, "fetchPublicUrlFile").mockImplementation((url) =>
      Promise.resolve({ url, fileName: url.slice(url.lastIndexOf("/") + 1), contentType: "image/png", contentLength: Buffer.from(PIXEL_PNG, "base64").length, base64: PIXEL_PNG }));
    try {
      const { itemId } = await call("homebox_create_item", { name: "Lamp", photoUrl: "https://images.example/front.png" });
      const entry = { name: "Lamp", photoUrl: "https://images.example/back.png", photoIsPrimary: false };
      const added = await call("homebox_upsert_items_bulk", { items: [entry] });
      const repeated = await call("homebox_upsert_items_bulk", { items: [entry] });

      expect(added).toMatchObject({ updated: [{ itemId, photo: { primary: false, reused: false } }], errors: [] });
      expect(repeated).toMatchObject({ updated: [{ itemId, photo: { primary: false, reused: true } }], errors: [] });
      const attachments = (await call("homebox_get_item", { itemId })).attachments as { title: string; primary: boolean }[];
      expect(Object.fromEntries(attachments.map(({ title, primary }) => [title, primary]))).toEqual({ "front.png": true, "back.png": false });
      expect(attachments).toHaveLength(2);
    } finally {
      download.mockRestore();
    }
  });

  it("registers an API key as a session and rejects an unknown token", async () => {
    const created = await call("homebox_create_api_key", { name: `e2e ${randomUUID()}` });
    const token = /hb_[\w-]+/.exec(JSON.stringify(created))?.[0];
    const registered = await call("homebox_register_token", { sessionKey: undefined, token });
    const unknown = await callRaw("homebox_register_token", { sessionKey: undefined, token: "hb_unknown" });

    expect(await call("homebox_get_user_self", { sessionKey: registered.sessionKey })).toEqual(await call("homebox_get_user_self"));
    expect(unknown.isError).toBe(true);
  });

  it("deletes only the requested collection", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Temporary" })).id;
    const collections = (await call("homebox_list_collections")).data as Array<Entry & { isDefault: boolean }>;
    expect(collections.filter((collection) => collection.isDefault)).toHaveLength(1);
    expect(collections.find((collection) => collection.id === collectionId)).toMatchObject({ name: "Temporary", isDefault: false });
    const before = collections.map((collection) => collection.id).sort();

    await call("homebox_delete_collection", { collectionId, confirm: true });

    const after = (await call("homebox_list_collections")).data.map((group) => group.id).sort();
    expect(after).toEqual(before.filter((id) => id !== collectionId));
  });

  it("changes only the given fields of tags, types, templates, notifiers and maintenance entries", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Edits" })).id;
    const resolved = await call("homebox_resolve_tags", { collectionId, labels: ["Parent", "Child"], createMissing: true });
    const [parentId, tagId] = (resolved.resolved as Entry[]).map((tag) => tag.id);
    await call("homebox_update_tag", { collectionId, tagId, description: "kept", color: "#ff0000", icon: "mdi-tag", parentId });
    await call("homebox_update_tag", { collectionId, tagId, name: "Renamed" });
    const tags = (await call("homebox_list_tags", { collectionId })).data;
    expect(tags.find((tag) => tag.id === tagId)).toMatchObject({ name: "Renamed", description: "kept", color: "#ff0000", icon: "mdi-tag", parentId });

    const type = await call("homebox_create_entity_type", { collectionId, name: "Shelf", isLocation: true, icon: "mdi-bookshelf" });
    await call("homebox_update_entity_type", { collectionId, entityTypeId: type.id, name: "Rack" });
    const types = (await call("homebox_list_entity_types", { collectionId })).data;
    expect(types.find((entry) => entry.id === type.id)).toMatchObject({ name: "Rack", isLocation: true, icon: "mdi-bookshelf" });

    const template = await call("homebox_create_template", { collectionId, name: "Laptop", description: "kept", notes: "kept", defaultInsured: true, customFields: { CPU: "M4" } });
    await call("homebox_update_template", { collectionId, templateId: template.id, name: "Notebook", customFields: { RAM: "16 GB" } });
    const changed = await call("homebox_get_template", { collectionId, templateId: template.id });
    expect(changed).toMatchObject({ name: "Notebook", description: "kept", notes: "kept", defaultInsured: true });
    expect(Object.fromEntries((changed.fields as Array<{ name: string; textValue: string }>).map(({ name, textValue }) => [name, textValue]))).toEqual({ CPU: "M4", RAM: "16 GB" });

    const notifier = await call("homebox_create_notifier", { collectionId, name: "Mail", url: "generic://example.com", isActive: true });
    await call("homebox_update_notifier", { collectionId, notifierId: notifier.id, name: "Post" });
    expect((await call("homebox_list_notifiers", { collectionId })).data).toMatchObject([{ name: "Post", isActive: true }]);

    const { itemId } = await call("homebox_create_item", { collectionId, name: "Boiler" });
    const entry = await call("homebox_create_maintenance_entry", { collectionId, itemId, name: "Service", description: "kept", scheduledDate: "2026-05-01", cost: 120.5 });
    await call("homebox_update_maintenance_entry", { collectionId, maintenanceId: entry.id, completedDate: "2026-05-02" });
    const [updated] = (await call("homebox_list_maintenance", { collectionId, itemId })).data as unknown as Array<Record<string, unknown>>;
    expect(updated).toMatchObject({ name: "Service", description: "kept" });
    expect(String(updated?.scheduledDate)).toContain("2026-05-01");
    expect(String(updated?.completedDate)).toContain("2026-05-02");
    expect(Number(updated?.cost)).toBe(120.5);
  });

  it("counts purchase values the way homebox_get_statistics describes it", async () => {
    const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const [yesterday, today, tomorrow] = [day(-1), day(0), day(1)];
    const collectionId = (await call("homebox_create_collection", { name: "Values" })).id;
    const item = { collectionId, purchaseTime: "2015-05-05", labels: ["tools"], createMissingTags: true, locationName: "Garage" };
    await call("homebox_create_item", { ...item, name: "Drill", quantity: 3, purchasePrice: 100 });
    await call("homebox_create_item", { ...item, name: "Old saw", purchasePrice: 1_000, archived: true });
    const values = async (args: Record<string, unknown>): Promise<unknown> => (await call("homebox_get_statistics", { collectionId, by: "purchase_price", ...args })).valueAtEnd;

    expect(await call("homebox_get_statistics", { collectionId })).toMatchObject({ totalItems: 1, totalItemPrice: 300 });
    expect((await call("homebox_get_statistics", { collectionId, by: "location" })).data).toMatchObject([{ name: "Garage", total: 1_100 }]);
    expect((await call("homebox_get_statistics", { collectionId, by: "tag" })).data).toMatchObject([{ name: "tools", total: 1_100 }]);
    expect(await values({ start: "2015-01-01", end: "2015-12-31" })).toBe(0);
    expect(await values({ start: yesterday, end: today })).toBe(0);
    expect(await values({ start: yesterday, end: tomorrow })).toBe(100);
  });

  it("leaves items without a location out of the location tree, as homebox_list_location_tree describes it", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Tree" })).id;
    const box = await call("homebox_create_item", { collectionId, name: "Box", locationName: "Garage" });
    await call("homebox_create_item", { collectionId, name: "Drill", parentId: box.itemId });
    const loose = await call("homebox_create_item", { collectionId, name: "Loose box" });
    await call("homebox_create_item", { collectionId, name: "Loose drill", parentId: loose.itemId });

    const tree = (await call("homebox_list_location_tree", { collectionId, withItems: true })).data;
    expect(tree).toMatchObject([{ name: "Garage", children: [{ name: "Box", type: "item", children: [{ name: "Drill" }] }] }]);
    expect(JSON.stringify(tree)).not.toContain("Loose");
  });

  it("adds, changes and removes custom fields of an item", async () => {
    const { itemId } = await call("homebox_create_item", { name: "Switch", customFields: { Ports: "8", Rack: "A" } });
    const fields = async (): Promise<Record<string, string>> => {
      const item = await call("homebox_get_item", { itemId });
      return Object.fromEntries((item.fields as Array<{ name: string; textValue: string }>).map(({ name, textValue }) => [name, textValue]));
    };

    await call("homebox_update_item", { itemId, patch: { customFields: { Ports: "16", Rack: null, Firmware: "2.1" } } });
    expect(await fields()).toEqual({ Ports: "16", Firmware: "2.1" });

    await call("homebox_update_item", { itemId, patch: { notes: "only notes" } });
    expect(await fields()).toEqual({ Ports: "16", Firmware: "2.1" });
    expect((await call("homebox_list_custom_fields")).data).toContain("Firmware");
    expect((await call("homebox_list_custom_fields", { field: "Firmware" })).data).toEqual(["2.1"]);
    expect((await call("homebox_list_items", { fields: ["Firmware=2.1"] })).items.map((item) => item.name)).toEqual(["Switch"]);
  });

  it("accepts the documented options of actions and rejects a wrong current password", async () => {
    const collectionId = (await call("homebox_create_collection", { name: "Wipe" })).id;
    await call("homebox_create_item", { collectionId, name: "Bolt", labels: ["metal"], createMissingTags: true, locationName: "Box" });
    expect(await call("homebox_run_inventory_action", { collectionId, action: "ensure_asset_ids" })).toHaveProperty("completed");
    await call("homebox_wipe_inventory", { collectionId, wipeTags: true, confirm: true });
    expect(await itemNames(collectionId)).toEqual([]);
    expect((await call("homebox_list_tags", { collectionId })).data).toEqual([]);

    const changed = await callRaw("homebox_change_password", { currentPassword: "wrong", newPassword: randomUUID() });
    expect(changed.isError).toBe(true);
  });

  it("ends the other sessions after a password change, but not this one or the API keys", async () => {
    const user = await testAccess();
    const newPassword = randomUUID();
    const signIn = (password: string): Promise<CallToolResult> =>
      callRaw("homebox_login", { sessionKey: undefined, username: user.login, password });
    const keyOf = (result: CallToolResult): string => (result.structuredContent as ToolData).sessionKey;
    const rejected = async (key: string): Promise<boolean> =>
      Boolean((await callRaw("homebox_get_user_self", { sessionKey: key })).isError);

    const current = keyOf(await signIn(user.password));
    const other = keyOf(await signIn(user.password));
    const created = await call("homebox_create_api_key", { sessionKey: current, name: "survivor" });
    const token = /hb_[\w-]+/.exec(JSON.stringify(created))?.[0];
    const apiKey = (await call("homebox_register_token", { sessionKey: undefined, token })).sessionKey;
    expect(await rejected(other)).toBe(false);

    await call("homebox_change_password", { sessionKey: current, currentPassword: user.password, newPassword });

    expect(await rejected(other)).toBe(true);
    expect(await rejected(current)).toBe(false);
    expect(await rejected(apiKey)).toBe(false);
    expect((await signIn(user.password)).isError).toBe(true);
    expect((await signIn(newPassword)).isError).toBeFalsy();
  });

  it("names a collection that the user cannot access", async () => {
    const collectionId = randomUUID();
    const result = await callRaw("homebox_list_items", { collectionId });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(`Homebox denied access to collection ${collectionId} (403)`);
  });
});

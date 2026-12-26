import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { e2eDisposableEnabled, testAccess } from "../support/e2e-access.js";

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
    const access = await testAccess();
    started = await startServer({
      homeboxBaseUrl: access.url,
      host: "127.0.0.1",
      port: 0,
      mcpPath: "/mcp",
      apiToken: "e2e-mcp-token",
      timeoutMs: 30_000,
      maxUploadBytes: 10 * 1024 * 1024,
      maxDownloadBytes: 10 * 1024 * 1024,
    });
    client = new Client({ name: "homebox-mcp-workflow-e2e", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: "Bearer e2e-mcp-token" } },
    }));
    sessionKey = (await call("homebox_login", { username: access.login, password: access.password })).sessionKey;
    cabin = (await call("homebox_create_group", { body: { name: "Cabin" } })).id;
  });

  afterAll(async () => {
    await client?.close();
    await started?.close();
  });

  it("creates locations that Homebox lists as locations and reuses them", async () => {
    const name = `Attic ${randomUUID()}`;
    const first = await call("homebox_find_or_create_location", { locationName: name });
    const second = await call("homebox_find_or_create_location", { locationName: name });

    expect(second.locationId).toBe(first.locationId);
    expect(await locationsNamed(name)).toHaveLength(1);
    expect(await itemNames()).not.toContain(name);
  });

  it("keeps a workflow with location, tag, details and photo in the requested collection", async () => {
    const before = await itemNames();
    expect(await itemNames(cabin)).toEqual([]);

    const created = await call("homebox_create_item_full", {
      collectionId: cabin,
      name: "Axe",
      notes: "sharp",
      insured: true,
      purchaseTime: "2026-01-02",
      labels: ["cabin-tools"],
      createMissingTags: true,
      locationName: "Shed/Wall",
    });
    await call("homebox_ensure_primary_photo", { collectionId: cabin, itemId: created.itemId, base64: PIXEL_PNG, fileName: "axe.png", contentType: "image/png" });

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
    const { itemId } = await call("homebox_create_item_full", { name: "Camera" });
    for (let round = 0; round < 3; round += 1) {
      await call("homebox_ensure_primary_photo", { itemId, base64: PIXEL_PNG, fileName: "camera.png", contentType: "image/png" });
    }

    const item = await call("homebox_get_item", { itemId });
    expect(item.attachments).toMatchObject([{ title: "camera.png", type: "photo", primary: true }]);
  });

  it("imports several products of one order without overwriting any of them", async () => {
    const collectionId = (await call("homebox_create_group", { body: { name: "Import" } })).id;
    const items = [
      { name: "USB cable", externalAssetId: "AE-1", orderId: "O-1" },
      { name: "Soldering iron", externalAssetId: "AE-2", orderId: "O-1" },
      { name: "USB cable", externalAssetId: "AE-3", orderId: "O-2" },
    ];
    const first = await call("homebox_import_items_bulk", { collectionId, items });
    const second = await call("homebox_import_items_bulk", { collectionId, items });

    expect(first).toMatchObject({ updated: [], errors: [] });
    expect(first.created).toHaveLength(3);
    expect(second).toMatchObject({ created: [], errors: [] });
    expect(second.updated.map((entry) => entry.itemId)).toEqual(first.created.map((entry) => entry.itemId));
    expect(await itemNames(collectionId)).toEqual(["Soldering iron", "USB cable", "USB cable"]);
  });

  it("does not overwrite an item with an external ID when an entry has only its name", async () => {
    const collectionId = (await call("homebox_create_group", { body: { name: "Names" } })).id;
    await call("homebox_import_items_bulk", { collectionId, items: [{ name: "Lamp", externalAssetId: "AE-1" }] });
    const first = await call("homebox_import_items_bulk", { collectionId, items: [{ name: "Lamp" }] });
    const second = await call("homebox_import_items_bulk", { collectionId, items: [{ name: "Lamp" }] });

    expect(first).toMatchObject({ updated: [], errors: [], created: [{ warnings: [expect.stringContaining("AE-1")] }] });
    expect(second).toMatchObject({ created: [], errors: [], updated: [{ itemId: first.created[0]?.itemId, matchedBy: "name" }] });
    expect(await itemNames(collectionId)).toEqual(["Lamp", "Lamp"]);
  });

  it("finds items again whose names contain search syntax", async () => {
    const collectionId = (await call("homebox_create_group", { body: { name: "Search syntax" } })).id;
    const items = ["27\" monitor 4K", "#12", "#5 wrench", "Shelf \"Big\" oak"].map((name) => ({ name }));
    await call("homebox_import_items_bulk", { collectionId, items });

    expect(await call("homebox_import_items_bulk", { collectionId, items })).toMatchObject({ created: [], errors: [] });
    expect(await itemNames(collectionId)).toHaveLength(items.length);
  });

  it("creates a tag and a nested location once for all entries of an import", async () => {
    const collectionId = (await call("homebox_create_group", { body: { name: "Shared" } })).id;
    const result = await call("homebox_import_items_bulk", {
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
    const created = await call("homebox_create_item_full", { collectionId: cabin, name: "Broken date", purchaseTime: "not-a-date" });

    expect(created).toMatchObject({ itemId: expect.any(String), errors: [{ stage: "details" }] });
    expect((await itemNames(cabin)).filter((name) => name === "Broken date")).toHaveLength(1);
  });

  it("saves the item fields that Homebox drops on create", async () => {
    const item = await call("homebox_create_item", { collectionId: cabin, body: { name: "Tent", insured: true, archived: true, assetId: "000-777" } });

    expect(await call("homebox_get_item", { collectionId: cabin, itemId: item.id })).toMatchObject({ name: "Tent", insured: true, archived: true, assetId: "000-777" });
  });

  it("saves the sale date given as soldTime", async () => {
    const { itemId } = await call("homebox_create_item_full", { name: "Old phone", soldTime: "2026-01-02" });
    expect((await call("homebox_get_item", { itemId })).soldDate).toContain("2026-01-02");

    await call("homebox_update_item", { itemId, patch: { soldTime: "2026-02-03" } });
    expect((await call("homebox_get_item", { itemId })).soldDate).toContain("2026-02-03");
  });

  it("keeps tags added by hand on a repeated import unless tagMode is replace", async () => {
    const reimport = async (labels: string[], options: Record<string, unknown> = {}): Promise<string[]> => {
      const result = await call("homebox_import_items_bulk", { createMissingTags: true, items: [{ name: "Router", externalAssetId: "TAGS-1", labels }], ...options });
      expect(result.errors).toEqual([]);
      const item = await call("homebox_get_item", { itemId: [...result.created, ...result.updated][0]?.itemId });
      return (item.tags as Entry[]).map((tag) => tag.name).sort();
    };

    expect(await reimport(["by-hand"])).toEqual(["by-hand"]);
    expect(await reimport(["network"])).toEqual(["by-hand", "network"]);
    expect(await reimport([])).toEqual(["by-hand", "network"]);
    expect(await reimport(["network"], { tagMode: "replace" })).toEqual(["network"]);
  });

  it("replaces the primary photo and returns the new one", async () => {
    const { itemId } = await call("homebox_create_item_full", { name: "Radio" });
    const photo = { itemId, fileName: "radio..front.png", contentType: "image/png" };
    const first = await call("homebox_ensure_primary_photo", { ...photo, base64: PIXEL_PNG });
    const otherPng = Buffer.concat([Buffer.from(PIXEL_PNG, "base64"), Buffer.from("other")]).toString("base64");

    const replaced = await call("homebox_replace_primary_photo", { ...photo, base64: otherPng, confirm: true });

    const attachments = (await call("homebox_get_item", { itemId })).attachments as { id: string; primary: boolean }[];
    expect(replaced.deletedPreviousPrimaryIds).toEqual([(first.attachment as { id: string }).id]);
    expect(attachments).toMatchObject([{ id: (replaced.attachment as { id: string }).id, primary: true }]);
  });

  it("adds a photo with photoIsPrimary=false without replacing the primary photo", async () => {
    // The download of public photo URLs is replaced, so the test does not depend on another server.
    const download = vi.spyOn(HomeboxClient.prototype, "fetchPublicUrlFile").mockImplementation((url) =>
      Promise.resolve({ url, fileName: url.slice(url.lastIndexOf("/") + 1), contentType: "image/png", contentLength: Buffer.from(PIXEL_PNG, "base64").length, base64: PIXEL_PNG }));
    try {
      const { itemId } = await call("homebox_create_item_full", { name: "Lamp", photoUrl: "https://images.example/front.png" });
      const entry = { name: "Lamp", photoUrl: "https://images.example/back.png", photoIsPrimary: false };
      const added = await call("homebox_import_items_bulk", { items: [entry] });
      const repeated = await call("homebox_import_items_bulk", { items: [entry] });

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
    const created = await call("homebox_create_api_key", { body: { name: `e2e ${randomUUID()}` } });
    const token = /hb_[\w-]+/.exec(JSON.stringify(created))?.[0];
    const registered = await call("homebox_register_token", { sessionKey: undefined, token });
    const unknown = await callRaw("homebox_register_token", { sessionKey: undefined, token: "hb_unknown" });

    expect(await call("homebox_get_user_self", { sessionKey: registered.sessionKey })).toEqual(await call("homebox_get_user_self"));
    expect(unknown.isError).toBe(true);
  });

  it("deletes only the requested collection", async () => {
    const collectionId = (await call("homebox_create_group", { body: { name: "Temporary" } })).id;
    expect((await call("homebox_get_group", { collectionId })).id).toBe(collectionId);
    const before = (await call("homebox_list_collections")).data.map((group) => group.id).sort();

    await call("homebox_delete_group", { collectionId, confirm: true });

    const after = (await call("homebox_list_collections")).data.map((group) => group.id).sort();
    expect(after).toEqual(before.filter((id) => id !== collectionId));
  });

  it("names a collection that the user cannot access", async () => {
    const collectionId = randomUUID();
    const result = await callRaw("homebox_list_items", { collectionId });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(`Homebox denied access to collection ${collectionId} (403)`);
  });
});

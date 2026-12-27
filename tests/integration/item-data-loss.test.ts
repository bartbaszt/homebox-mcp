import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { startFakeHomebox, type FakeEntity, type FakeHomebox } from "../support/fake-homebox.js";

const PHOTO_URL = "https://images.example/";

let homebox: FakeHomebox;
let server: StartedServer;
let mcp: Client;

beforeEach(async () => {
  homebox = await startFakeHomebox();
  server = await startServer({ homeboxBaseUrl: homebox.url, host: "127.0.0.1", port: 0, mcpPath: "/mcp", timeoutMs: 5_000, maxUploadBytes: 1024, maxDownloadBytes: 1024, toolProfile: "extended" });
  mcp = new Client({ name: "item-data-loss-test", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));

  // Public photo URLs cannot point to a local mock, so the download is replaced. The content depends on the URL.
  vi.spyOn(HomeboxClient.prototype, "fetchPublicUrlFile").mockImplementation((url) => {
    const content = Buffer.from(`RIFF0000WEBP ${url}`);
    return Promise.resolve({ url, fileName: url.replace(PHOTO_URL, ""), contentType: "image/webp", contentLength: content.length, base64: content.toString("base64") });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await mcp.close();
  await server.close();
  await homebox.close();
});

const call = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
  (await mcp.callTool({ name, arguments: { token: "Bearer token", ...args } })) as CallToolResult;
const text = (result: CallToolResult): string => result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
const only = (): FakeEntity => {
  const [item, ...others] = homebox.items();
  if (!item || others.length > 0) throw new Error(`Expected one item, found ${homebox.items().length}`);
  return item;
};
const tagNames = (): string[] => only().tags.map((tag) => tag.name).sort();
const methods = (): string[] => homebox.requests.map((request) => request.method).filter((method) => method !== "GET");

describe("homebox_create_item", () => {
  it("saves the fields that Homebox drops on create", async () => {
    const result = await call("homebox_create_item", { name: "Drill", insured: true, archived: true, assetId: "000-777" });

    expect(result.isError).toBeFalsy();
    expect(only()).toMatchObject({ name: "Drill", insured: true, archived: true, assetId: "000-777" });
  });

  it("sends a single request when Homebox stores every field on create", async () => {
    await call("homebox_create_item", { name: "Drill", description: "18 V", quantity: 2, manufacturer: "Acme" });

    expect(only()).toMatchObject({ description: "18 V", quantity: 2, manufacturer: "Acme" });
    expect(methods()).toEqual(["POST"]);
  });

  it("names the created item when the follow-up update fails", async () => {
    homebox.failNext("PUT", /\/entities\//);
    const result = await call("homebox_create_item", { name: "Drill", insured: true, assetId: "000-777" });

    expect(result.structuredContent).toMatchObject({ itemId: only().id, errors: [{ stage: "details" }] });
    expect(text(result)).toContain(`Item ${only().id} was created but is incomplete`);
    expect(text(result)).toContain("Do not create it again");
  });
});

describe("sale date", () => {
  it.each([["soldTime"], ["soldDate"]])("saves %s through every tool that writes item details", async (key) => {
    await call("homebox_create_item", { name: "Drill", [key]: "2026-01-01" });
    expect(only().soldDate).toBe("2026-01-01");

    await call("homebox_update_item", { itemId: only().id, patch: { [key]: "2026-02-02" } });
    expect(only().soldDate).toBe("2026-02-02");

    await call("homebox_upsert_items_bulk", { items: [{ name: "Drill", [key]: "2026-03-03" }] });
    expect(only().soldDate).toBe("2026-03-03");
  });
});

describe("tags and locations that do not exist", () => {
  const missing = [expect.stringContaining("Tags not found and not set: Tools") as string, expect.stringContaining("Location 'House/Garage' not found and not set ('House' is missing)") as string];
  const entry = { name: "Drill", labels: ["Tools"], locationName: "House/Garage" };

  it("creates them when the call asks for it", async () => {
    await call("homebox_upsert_items_bulk", { createMissingTags: true, items: [entry] });

    expect(tagNames()).toEqual(["Tools"]);
    expect(only().parent?.name).toBe("Garage");
  });

  it("reports them for created and updated items when the call forbids creating them", async () => {
    const options = { createMissingLocation: false, items: [entry] };
    const created = await call("homebox_upsert_items_bulk", options);
    const updated = await call("homebox_upsert_items_bulk", options);

    expect(created.structuredContent).toMatchObject({ created: [{ warnings: missing }], errors: [] });
    expect(updated.structuredContent).toMatchObject({ updated: [{ warnings: missing }], errors: [] });
    expect(text(created)).toContain("1 item(s) have warnings");
    expect(homebox.locations()).toEqual([]);
  });

  it("reports them in a dry run", async () => {
    const result = await call("homebox_upsert_items_bulk", { createMissingLocation: false, dryRun: true, items: [entry] });

    expect(result.structuredContent).toMatchObject({ dryRun: true, created: [{ warnings: missing }] });
    expect(methods()).toEqual([]);
  });

  it("reports them for a single item", async () => {
    const result = await call("homebox_create_item", { ...entry, createMissingLocation: false });

    expect(result.structuredContent).toMatchObject({ itemId: only().id, warnings: missing });
    expect(text(result)).toContain("Tags not found and not set: Tools");
  });

  it("lets one entry override the options of the call", async () => {
    await call("homebox_upsert_items_bulk", { createMissingTags: true, items: [{ name: "Drill", labels: ["Tools"], createMissingTags: false }] });

    expect(tagNames()).toEqual([]);
  });

  it("prefers the location name of an entry to the location ID of the call", async () => {
    const { structuredContent } = await call("homebox_resolve_location", { locationName: "Attic", createMissing: true });
    const { locationId } = structuredContent as { locationId: string };
    await call("homebox_upsert_items_bulk", { locationId, items: [{ name: "Drill", locationName: "Garage" }, { name: "Saw" }] });

    expect(homebox.items().map((item) => [item.name, item.parent?.name])).toEqual([["Drill", "Garage"], ["Saw", "Attic"]]);
  });
});

describe("tags of an item that is imported again", () => {
  const reimport = (options: Record<string, unknown> = {}, item: Record<string, unknown> = { labels: ["Tools"] }): Promise<CallToolResult> =>
    call("homebox_upsert_items_bulk", { createMissingTags: true, items: [{ name: "Drill", externalAssetId: "AE-1", ...item }], ...options });

  beforeEach(async () => {
    await reimport({}, { labels: ["Imported", "By hand"] });
  });

  it("keeps the existing tags by default", async () => {
    await reimport();
    expect(tagNames()).toEqual(["By hand", "Imported", "Tools"]);
  });

  it("replaces them with tagMode=replace", async () => {
    await reimport({ tagMode: "replace" });
    expect(tagNames()).toEqual(["Tools"]);
  });

  it.each([["merge"], ["replace"]])("does not touch them without labels when tagMode is %s", async (tagMode) => {
    await reimport({ tagMode }, {});
    expect(tagNames()).toEqual(["By hand", "Imported"]);
  });

  it("shows the resulting tags in a dry run", async () => {
    const current = only().tags.map((tag) => tag.id);
    const result = await reimport({ dryRun: true }, { labels: ["Imported"] });

    expect(result.structuredContent).toMatchObject({ updated: [{ payload: { tagIds: current } }] });
    expect(tagNames()).toEqual(["By hand", "Imported"]);
  });
});

describe("photoIsPrimary=false", () => {
  const importPhoto = (photo: string, photoIsPrimary: boolean): Promise<CallToolResult> =>
    call("homebox_upsert_items_bulk", { items: [{ name: "Drill", photoUrl: `${PHOTO_URL}${photo}`, photoIsPrimary }] });
  const photos = (): unknown[] => only().attachments.map(({ title, type, primary }) => [title, type, primary]);

  it("adds the photo once and keeps the current primary photo", async () => {
    await importPhoto("front.webp", true);
    const added = await importPhoto("back.webp", false);
    const repeated = await importPhoto("back.webp", false);

    expect(added.structuredContent).toMatchObject({ updated: [{ photoStatus: "uploaded", photo: { primary: false, reused: false } }], errors: [] });
    expect(repeated.structuredContent).toMatchObject({ updated: [{ photo: { primary: false, reused: true } }], errors: [] });
    expect(photos()).toEqual([["front.webp", "photo", true], ["back.webp", "photo", false]]);
  });

  it("reports the first photo of an item as primary, because Homebox makes it primary", async () => {
    const result = await call("homebox_create_item", { name: "Drill", photoUrl: `${PHOTO_URL}front.webp`, photoIsPrimary: false });

    expect(result.structuredContent).toMatchObject({ photo: { primary: true, primaryAttachmentId: only().attachments[0]?.id } });
    expect(photos()).toEqual([["front.webp", "photo", true]]);
  });
});

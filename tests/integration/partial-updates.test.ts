import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HomeboxClient, type JsonObject } from "../../src/homebox-client.js";
import { startFakeHomebox, type FakeHomebox } from "../support/fake-homebox.js";

const TOKEN = "Bearer token";
const UNKNOWN_ID = "11111111-1111-4111-8111-111111111111";

let homebox: FakeHomebox;
let client: HomeboxClient;

beforeEach(async () => {
  homebox = await startFakeHomebox();
  client = new HomeboxClient(homebox.url, 5_000, 1024, 1024);
});

afterEach(async () => {
  await homebox.close();
});

const created = async (record: Promise<unknown>): Promise<JsonObject & { id: string }> => (await record) as JsonObject & { id: string };
const found = async (records: Promise<unknown>, id: string): Promise<JsonObject | undefined> => ((await records) as JsonObject[]).find((record) => record.id === id);

// Homebox replaces the whole record on PUT, so an update that sends only the changed fields clears all the others.
describe("updates that change one field", () => {
  it("keep the other fields of a tag", async () => {
    const parent = await created(client.createTag(TOKEN, "Tools"));
    const { id } = await created(client.createTag(TOKEN, "Drills"));
    const details = { description: "Power tools", color: "#ff0000", icon: "mdi-drill", parentId: parent.id };
    await client.updateTag(TOKEN, id, { name: "Drills", ...details });

    await client.updateTag(TOKEN, id, { name: "Power drills" });

    expect(await client.getTag(TOKEN, id)).toMatchObject({ name: "Power drills", ...details });
  });

  it("remove the parent of a tag only when parentId is null", async () => {
    const parent = await created(client.createTag(TOKEN, "Tools"));
    const { id } = await created(client.createTag(TOKEN, "Drills"));
    await client.updateTag(TOKEN, id, { name: "Drills", color: "#ff0000", parentId: parent.id });

    await client.updateTag(TOKEN, id, { parentId: null });

    expect(await client.getTag(TOKEN, id)).toMatchObject({ name: "Drills", color: "#ff0000", parentId: "00000000-0000-0000-0000-000000000000" });
  });

  it("keep the other fields of an entity type", async () => {
    const details = { isLocation: true, icon: "mdi-shelf", defaultTemplateId: "template-1" };
    const { id } = await created(client.createEntityType(TOKEN, { name: "Shelf", ...details }));

    await client.updateEntityType(TOKEN, id, { name: "Rack" });

    expect(await found(client.listEntityTypes(TOKEN), id)).toMatchObject({ name: "Rack", ...details });
  });

  it("keep the other fields of a template", async () => {
    const tag = await created(client.createTag(TOKEN, "Tools"));
    const location = await created(client.createLocation(TOKEN, { name: "Garage" }));
    const details = { description: "For tools", notes: "Check yearly", defaultQuantity: 3, defaultManufacturer: "Acme", defaultInsured: true, includePurchaseFields: true, fields: [{ type: "text", name: "Voltage", textValue: "18 V" }] };
    const { id } = await created(client.createEntityTemplate(TOKEN, { name: "Tool", ...details, defaultTagIds: [tag.id], defaultLocationId: location.id }));

    await client.updateEntityTemplate(TOKEN, id, { name: "Power tool" });

    expect(await client.getEntityTemplate(TOKEN, id)).toMatchObject({ name: "Power tool", ...details, defaultTags: [{ id: tag.id }], defaultLocation: { id: location.id } });
  });

  it("keep a notifier active", async () => {
    const { id } = await created(client.createNotifier(TOKEN, { name: "Phone", url: "ntfy://example.com/topic", isActive: true }));

    await client.updateNotifier(TOKEN, id, { name: "My phone" });

    expect(await found(client.listNotifiers(TOKEN), id)).toMatchObject({ name: "My phone", url: "ntfy://example.com/topic", isActive: true });
  });

  it("keep the other fields of a maintenance entry", async () => {
    homebox.addItem({ name: "Drill" });
    const [item] = homebox.items();
    const { id } = await created(client.createEntityMaintenance(TOKEN, item?.id ?? "", { name: "Oil", description: "10W-40", scheduledDate: "2027-01-10", cost: "12.5" }));

    await client.updateMaintenanceEntry(TOKEN, id, { completedDate: "2027-01-12" });

    expect(await found(client.listMaintenance(TOKEN), id)).toMatchObject({ name: "Oil", description: "10W-40", scheduledDate: "2027-01-10", completedDate: "2027-01-12", cost: "12.5" });
  });

  it("keep the currency of a collection", async () => {
    await client.updateGroup(TOKEN, { name: "Home", currency: "PLN" });

    await client.updateGroup(TOKEN, { name: "House" });

    expect(await client.getGroup(TOKEN)).toMatchObject({ name: "House", currency: "PLN" });
  });

  it("keep the email address of the user", async () => {
    await client.updateUserSelf(TOKEN, { name: "New Name" });

    expect(await client.getUserSelf(TOKEN)).toMatchObject({ item: { name: "New Name", email: "user@example.com" } });
  });

  it("keep the other settings of the user", async () => {
    await client.updateUserSettings(TOKEN, { theme: "dark" });

    expect(await client.getUserSettings(TOKEN)).toEqual({ item: { theme: "dark", language: "en", itemsPerPage: 24 } });
  });

  it.each<[string, (id: string) => Promise<unknown>]>([
    ["tag", (id) => client.updateTag(TOKEN, id, { name: "x" })],
    ["entity type", (id) => client.updateEntityType(TOKEN, id, { name: "x" })],
    ["template", (id) => client.updateEntityTemplate(TOKEN, id, { name: "x" })],
    ["notifier", (id) => client.updateNotifier(TOKEN, id, { name: "x" })],
    ["maintenance entry", (id) => client.updateMaintenanceEntry(TOKEN, id, { name: "x" })],
  ])("do not write an unknown %s", async (_name, update) => {
    await expect(update(UNKNOWN_ID)).rejects.toMatchObject({ kind: "not_found" });

    expect(homebox.requests.filter(({ method }) => method === "PUT")).toEqual([]);
  });
});

// Homebox does not check the entity in the path, so a wrong item ID would reach the file of another item.
describe("an attachment that belongs to another item", () => {
  const wrongItem = async (): Promise<{ itemId: string; attachmentId: string }> => {
    homebox.addItem({ name: "Drill" });
    homebox.addItem({ name: "Saw" });
    const [owner, other] = homebox.items();
    const entityId = owner?.id ?? "";
    await client.uploadEntityAttachment({ token: TOKEN, entityId, fileName: "drill.png", base64: "AAAA", type: "photo", primary: true });
    return { itemId: other?.id ?? "", attachmentId: homebox.items()[0]?.attachments[0]?.id ?? "" };
  };

  it.each<[string, (itemId: string, attachmentId: string) => Promise<unknown>]>([
    ["updated", (itemId, attachmentId) => client.updateEntityAttachment(TOKEN, itemId, attachmentId, { type: "receipt" })],
    ["updated with all its values", (itemId, attachmentId) => client.updateEntityAttachment(TOKEN, itemId, attachmentId, { title: "x", type: "receipt", primary: false })],
    ["deleted", (itemId, attachmentId) => client.deleteEntityAttachment(TOKEN, itemId, attachmentId)],
  ])("is not %s", async (_name, change) => {
    const { itemId, attachmentId } = await wrongItem();

    await expect(change(itemId, attachmentId)).rejects.toMatchObject({ kind: "not_found", message: `Item ${itemId} has no attachment ${attachmentId}. Nothing was changed.` });

    expect(homebox.items()[0]?.attachments).toEqual([{ id: attachmentId, title: "drill.png", type: "photo", primary: true }]);
    expect(homebox.requests.filter(({ method }) => method === "PUT" || method === "DELETE")).toEqual([]);
  });

  it("is still updated and deleted through its own item", async () => {
    const { attachmentId } = await wrongItem();
    const itemId = homebox.items()[0]?.id ?? "";

    await client.updateEntityAttachment(TOKEN, itemId, attachmentId, { title: "front.png" });
    expect(homebox.items()[0]?.attachments).toEqual([{ id: attachmentId, title: "front.png", type: "photo", primary: true }]);

    await client.deleteEntityAttachment(TOKEN, itemId, attachmentId);
    expect(homebox.items()[0]?.attachments).toEqual([]);
  });
});

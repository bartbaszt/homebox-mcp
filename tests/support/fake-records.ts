import { randomUUID } from "node:crypto";

type JsonObject = Record<string, unknown>;

const NO_ID = "00000000-0000-0000-0000-000000000000";

/** Answer of the fake: a status with a JSON body. */
export interface FakeAnswer {
  status: number;
  body?: unknown;
}

export interface FakeRecordContext {
  tags: JsonObject[];
  locations: () => JsonObject[];
}

/** Builds the stored record from a request body. Undefined means that Homebox answers 500. */
type Write = (body: JsonObject, current: JsonObject, context: FakeRecordContext) => JsonObject | undefined;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const reference = (record: JsonObject | undefined): JsonObject | null => (record ? { id: record.id, name: record.name } : null);

const writeTag: Write = (body) => ({ name: body.name, description: text(body.description), color: text(body.color), icon: text(body.icon), parentId: body.parentId ?? NO_ID });

const writeEntityType: Write = (body) => ({
  name: body.name,
  isLocation: body.isLocation === true,
  icon: text(body.icon),
  ...(body.defaultTemplateId ? { defaultTemplateId: body.defaultTemplateId } : {}),
});

/** Homebox keeps the default texts and the quantity when they are missing, and clears everything else. */
const writeTemplate: Write = (body, current, { tags, locations }) => {
  const kept = { defaultQuantity: 1, defaultName: "", defaultDescription: "", defaultManufacturer: "", defaultModelNumber: "", defaultWarrantyDetails: "" };
  const tagIds = Array.isArray(body.defaultTagIds) ? body.defaultTagIds : [];
  return {
    name: body.name,
    description: text(body.description),
    notes: text(body.notes),
    ...Object.fromEntries(Object.entries(kept).map(([name, fallback]) => [name, body[name] ?? current[name] ?? fallback])),
    ...Object.fromEntries(["defaultInsured", "defaultLifetimeWarranty", "includeWarrantyFields", "includePurchaseFields", "includeSoldFields"].map((name) => [name, body[name] === true])),
    defaultLocation: reference(locations().find((location) => location.id === body.defaultLocationId)),
    defaultTags: tags.filter((tag) => tagIds.includes(tag.id)).map(reference),
    fields: Array.isArray(body.fields) ? body.fields : [],
  };
};

const writeNotifier: Write = (body, current) => ({ name: body.name, isActive: body.isActive === true, url: body.url ?? current.url });

const writeMaintenance: Write = (body, current) => {
  if (!text(body.name) || (body.cost !== undefined && typeof body.cost !== "string") || !(body.completedDate || body.scheduledDate)) return undefined;
  return {
    name: body.name,
    description: text(body.description),
    completedDate: text(body.completedDate),
    scheduledDate: text(body.scheduledDate),
    cost: body.cost ?? "0",
    itemID: current.itemID,
    itemName: current.itemName,
  };
};

const KINDS: Record<string, { write: Write; readsOne: boolean }> = {
  tags: { write: writeTag, readsOne: true },
  "entity-types": { write: writeEntityType, readsOne: false },
  templates: { write: writeTemplate, readsOne: true },
  notifiers: { write: writeNotifier, readsOne: false },
  maintenance: { write: writeMaintenance, readsOne: false },
};

/** Stores a new record of this kind. Returns the answer of Homebox. */
export function createRecord(kind: string, records: JsonObject[], body: JsonObject, context: FakeRecordContext, extra: JsonObject = {}): FakeAnswer {
  if (!text(body.name)) return { status: 422, body: { error: "name is required" } };
  const written = KINDS[kind]?.write(body, extra, context);
  if (!written) return { status: 500, body: { error: "Unknown Error" } };
  const record = { id: randomUUID(), createdAt: "2026-01-01T00:00:02Z", ...written };
  records.push(record);
  return { status: 201, body: record };
}

/**
 * GET, PUT and DELETE of one record. As in Homebox v0.27.1 a PUT replaces the whole record,
 * so a key that is missing in the body loses its value.
 */
export function handleRecord(method: string, kind: string, id: string, records: JsonObject[], body: JsonObject, context: FakeRecordContext): FakeAnswer {
  const index = records.findIndex((record) => record.id === id);
  const current = records[index];
  const { write, readsOne } = KINDS[kind] ?? {};
  if (!current || !write || (method === "GET" && !readsOne)) return { status: 404, body: { error: "Not Found" } };
  if (method === "GET") return { status: 200, body: current };
  if (method === "DELETE") {
    records.splice(index, 1);
    return { status: 204 };
  }
  if (method !== "PUT") return { status: 405, body: { error: method } };
  const written = text(body.name) ? write(body, current, context) : undefined;
  if (!written) return { status: 500, body: { error: "Unknown Error" } };
  records[index] = { id, createdAt: current.createdAt, ...written };
  return { status: 200, body: records[index] };
}

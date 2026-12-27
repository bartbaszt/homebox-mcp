import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

import { createRecord, handleRecord, type FakeAnswer } from "./fake-records.js";
import { json, startMockHomebox, type MockHomeboxRequest, type MockHomeboxServer } from "./mock-homebox.js";

type JsonObject = Record<string, unknown>;

interface EntityType extends JsonObject {
  id: string;
  name: string;
  isLocation: boolean;
  createdAt: string;
}

interface Tag extends JsonObject {
  id: string;
  name: string;
}

export interface FakeEntity extends JsonObject {
  id: string;
  name: string;
  archived: boolean;
  parent: { id: string; name: string } | null;
  entityType: EntityType;
  tags: Array<{ id: string; name: string }>;
  fields: JsonObject[];
  attachments: Attachment[];
}

interface Attachment extends JsonObject {
  id: string;
  title: string;
  type: string;
  primary: boolean;
}

interface Collection {
  id: string;
  name: string;
  entities: Map<string, FakeEntity>;
  currency: string;
  tags: Tag[];
  entityTypes: EntityType[];
  templates: JsonObject[];
  notifiers: JsonObject[];
  maintenance: JsonObject[];
}

export interface FakeHomebox extends MockHomeboxServer {
  /** Entity types of the default collection. */
  entityTypes: EntityType[];
  defaultCollectionId: string;
  addCollection: (name: string) => string;
  items: (collectionId?: string) => FakeEntity[];
  locations: (collectionId?: string) => FakeEntity[];
  /** Stores an item of the default collection without a request. */
  addItem: (item: { name: string; fields?: JsonObject[] }) => void;
  /** Fails the next request that matches, before it changes any data. */
  failNext: (method: string, path: RegExp, status?: number) => void;
  /** Answers the next upload with 201 but does not store the file, as Homebox v0.27.1 does when its database is busy. */
  loseNextUpload: () => void;
  /** Stores this photo just before the next upload, as a parallel upload of another client does. */
  addPhotoBeforeNextUpload: (title: string, content: Buffer) => void;
}

/**
 * Keys that Homebox v0.27.1 reads (EntityCreate and EntityUpdate). Homebox drops any other key without an error.
 * The fake answers 400 instead, so a test fails when a tool sends data that Homebox would lose.
 */
const CREATE_KEYS = new Set(["name", "description", "quantity", "parentId", "locationId", "manufacturer", "modelNumber", "entityTypeId", "tagIds"]);
const UPDATE_DEFAULTS: JsonObject = {
  description: "",
  quantity: 0,
  insured: false,
  archived: false,
  assetId: "",
  manufacturer: "",
  modelNumber: "",
  serialNumber: "",
  notes: "",
  purchaseDate: "",
  purchaseFrom: "",
  purchasePrice: 0,
  soldDate: "",
  soldTo: "",
  soldPrice: 0,
  soldNotes: "",
  lifetimeWarranty: false,
  warrantyExpires: "",
  warrantyDetails: "",
};
const UPDATE_KEYS = new Set([...Object.keys(UPDATE_DEFAULTS), "id", "name", "parentId", "locationId", "entityTypeId", "tagIds", "fields", "syncChildEntityLocations"]);
const LIST_QUERY_KEYS = new Set(["q", "page", "pageSize", "tags", "negateTags", "matchAllTags", "parentIds", "filterChildren", "entityTypeIds", "isLocation", "includeArchived", "orderBy", "orderDirection", "fields", "tenant"]);
const PHOTO_NAME = /\.(jpe?g|png|webp|gif|bmp|tiff|avif|ico|heic|jxl)$/i;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Homebox matches every word of `q` on its own; a double quote starts a phrase that runs to the next quote. */
function searchTokens(q: string): string[] {
  const tokens = [""];
  let quoted = false;
  for (const character of q.toLowerCase()) {
    if (character === "\"") {
      if (quoted) tokens.push("");
      quoted = !quoted;
    } else if (!quoted && /\s/.test(character)) tokens.push("");
    else tokens[tokens.length - 1] += character;
  }
  return tokens.filter(Boolean);
}

const digits = (value: unknown): number => Number(String(value).replace(/\D/g, ""));

/**
 * Stateful in-memory Homebox with the semantics of v0.27.1: POST keeps core fields only, PUT replaces the whole entity,
 * and the X-Tenant header selects the collection (the default collection of the user without it).
 */
export async function startFakeHomebox(): Promise<FakeHomebox> {
  const failures: Array<{ method: string; path: RegExp; status: number }> = [];
  let uploadsToLose = 0;
  const parallelPhotos: Array<{ title: string; content: Buffer }> = [];
  const contents = new Map<string, Buffer>();
  const collections = new Map<string, Collection>();
  const addCollection = (name: string): Collection => {
    const id = randomUUID();
    const collection: Collection = {
      id,
      name,
      currency: "USD",
      entities: new Map(),
      tags: [],
      templates: [],
      notifiers: [],
      maintenance: [],
      entityTypes: [
        { id: `item-type-of-${id}`, name: "Item", isLocation: false, createdAt: "2026-01-01T00:00:00Z" },
        { id: `location-type-of-${id}`, name: "Location", isLocation: true, createdAt: "2026-01-01T00:00:01Z" },
      ],
    };
    collections.set(id, collection);
    return collection;
  };
  const defaultCollection = addCollection("Default");
  let user: JsonObject = { id: randomUUID(), name: "Test User", email: "user@example.com", isSuperuser: false, defaultGroupId: defaultCollection.id };
  let settings: JsonObject = { theme: "homebox", language: "en", itemsPerPage: 24 };

  const relations = ({ entities, tags }: Collection, body: JsonObject): Pick<FakeEntity, "parent" | "tags"> => {
    const parent = typeof body.parentId === "string" ? entities.get(body.parentId) : undefined;
    const tagIds = Array.isArray(body.tagIds) ? body.tagIds : [];
    return {
      parent: parent ? { id: parent.id, name: parent.name } : null,
      tags: tags.filter((tag) => tagIds.includes(tag.id)),
    };
  };

  const add = (collection: Collection, body: JsonObject & { name: string }, entityType: EntityType): FakeEntity => {
    const { entities } = collection;
    const entity: FakeEntity = {
      ...UPDATE_DEFAULTS,
      description: body.description ?? "",
      quantity: body.quantity ?? 0,
      manufacturer: body.manufacturer ?? "",
      modelNumber: body.modelNumber ?? "",
      ...relations(collection, body),
      id: randomUUID(),
      name: body.name,
      archived: false,
      assetId: `000-${String(entities.size + 1).padStart(3, "0")}`,
      entityType,
      fields: [],
      attachments: [],
    };
    entities.set(entity.id, entity);
    return entity;
  };

  const create = (collection: Collection, body: JsonObject, res: ServerResponse): void => {
    const { entityTypes } = collection;
    const unknown = Object.keys(body).filter((name) => !CREATE_KEYS.has(name));
    if (unknown.length > 0) return json(res, 400, { error: `POST /entities would drop: ${unknown.join(", ")}` });
    if (typeof body.name !== "string" || !body.name) return json(res, 422, { error: "name is required" });
    const entityType = entityTypes.find((type) => (body.entityTypeId === undefined ? !type.isLocation : type.id === body.entityTypeId));
    if (!entityType) return json(res, 500, { error: "Unknown Error" });
    return json(res, 201, add(collection, { ...body, name: body.name }, entityType));
  };

  const replace = (collection: Collection, current: FakeEntity, body: JsonObject, res: ServerResponse): void => {
    const { entities, entityTypes } = collection;
    const unknown = Object.keys(body).filter((name) => !UPDATE_KEYS.has(name) && !(name in current));
    if (unknown.length > 0) return json(res, 400, { error: `PUT /entities would drop: ${unknown.join(", ")}` });
    if (typeof body.name !== "string" || !body.name) return json(res, 422, { error: "name is required" });
    const fields = (Array.isArray(body.fields) ? body.fields : []) as JsonObject[];
    if (fields.some((field) => !["text", "number", "boolean", "time"].includes(String(field.type)))) return json(res, 500, { error: "Unknown Error" });
    const scalars = Object.fromEntries(Object.entries(UPDATE_DEFAULTS).map(([name, fallback]) => [name, body[name] ?? fallback]));
    const updated: FakeEntity = {
      ...scalars,
      ...relations(collection, body),
      id: current.id,
      name: body.name,
      archived: body.archived === true,
      entityType: entityTypes.find((type) => type.id === body.entityTypeId) ?? current.entityType,
      fields: fields.map((field) => ({ ...field, id: field.id ?? randomUUID() })),
      attachments: current.attachments,
    };
    entities.set(current.id, updated);
    return json(res, 200, updated);
  };

  /** Homebox keeps one primary photo per entity and makes the first photo primary by itself. Other files are never primary. */
  const settlePrimary = (entity: FakeEntity, attachment: Attachment): void => {
    const otherPhotos = entity.attachments.filter((other) => other !== attachment && other.type === "photo");
    if (attachment.type !== "photo") attachment.primary = false;
    else if (attachment.primary) for (const other of otherPhotos) other.primary = false;
  };

  const store = (entity: FakeEntity, attachment: Attachment, content: Buffer): void => {
    contents.set(attachment.id, content);
    entity.attachments = [...entity.attachments, attachment];
    settlePrimary(entity, attachment);
  };

  const upload = (entity: FakeEntity, { bodyBytes, bodyText }: MockHomeboxRequest, res: ServerResponse): void => {
    for (const { title, content } of parallelPhotos.splice(0)) store(entity, { id: randomUUID(), title, type: "photo", primary: true }, content);
    if (uploadsToLose > 0) {
      uploadsToLose -= 1;
      return json(res, 201, entity);
    }
    const form = Object.fromEntries([...bodyText.matchAll(/name="(\w+)"\r\n\r\n([^\r\n]*)/g)].map(([, name, value]) => [name, value]));
    const title = (form.name ?? "").replaceAll("..", "");
    const type = form.type ?? (PHOTO_NAME.test(title) ? "photo" : "attachment");
    const isFirstPhoto = !entity.attachments.some((other) => other.type === "photo");
    const attachment: Attachment = { id: randomUUID(), title, type, primary: form.primary === "true" || isFirstPhoto };
    const content = /filename="[^\r\n]*\r\n(?:[^\r\n]+\r\n)*\r\n([\s\S]*?)\r\n--/.exec(bodyBytes.toString("latin1"))?.[1] ?? "";
    store(entity, attachment, Buffer.from(content, "latin1"));
    return json(res, 201, entity);
  };

  /** Like Homebox, replaces title, type and primary: a key that is missing in the body loses its value. */
  const replaceAttachment = (entity: FakeEntity, attachment: Attachment, body: JsonObject, res: ServerResponse): void => {
    if (typeof body.type !== "string" || !body.type) return json(res, 500, { error: "Unknown Error" });
    Object.assign(attachment, { title: body.title ?? "", type: body.type, primary: body.primary === true });
    settlePrimary(entity, attachment);
    return json(res, 200, entity);
  };

  const list = ({ entities }: Collection, query: URLSearchParams, res: ServerResponse): void => {
    const unknown = [...query.keys()].filter((name) => !LIST_QUERY_KEYS.has(name));
    if (unknown.length > 0) return json(res, 400, { error: `GET /entities ignores: ${unknown.join(", ")}` });
    const tokens = searchTokens(query.get("q") ?? "");
    const assetNumber = /^#[\d-]+$/.test(query.get("q") ?? "") ? digits(query.get("q")) : undefined;
    const fieldFilters = query.getAll("fields");
    const matching = [...entities.values()].filter((entity) => {
      if (entity.entityType.isLocation !== (query.get("isLocation") === "true")) return false;
      if (entity.archived && query.get("includeArchived") !== "true") return false;
      if (assetNumber !== undefined) return digits(entity.assetId) === assetNumber;
      const texts = [entity.name, entity.description, entity.notes, ...entity.fields.map((field) => field.textValue)].map((text) => String(text).toLowerCase());
      if (!tokens.every((token) => texts.some((text) => text.includes(token)))) return false;
      return fieldFilters.length === 0 || entity.fields.some((field) => fieldFilters.includes(`${String(field.name)}=${String(field.textValue)}`));
    });
    if (query.get("orderBy") !== "createdAt") matching.sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)));
    else if (query.get("orderDirection") !== "asc") matching.reverse();
    const page = Math.max(1, Number(query.get("page") ?? 1));
    const pageSize = Number(query.get("pageSize") ?? 100);
    const items = matching.slice((page - 1) * pageSize, page * pageSize).map((entity) => {
      const summary: JsonObject = { ...entity };
      for (const detail of ["fields", "attachments", "notes", "serialNumber"]) delete summary[detail];
      return summary;
    });
    return json(res, 200, { items, page, pageSize, total: matching.length });
  };

  /** Tags, entity types, templates, notifiers and maintenance entries. Undefined when the route is something else. */
  const handleRecords = (collection: Collection, { method, path, query }: MockHomeboxRequest, body: JsonObject): FakeAnswer | undefined => {
    const lists: Record<string, JsonObject[]> = {
      tags: collection.tags,
      "entity-types": collection.entityTypes,
      templates: collection.templates,
      notifiers: collection.notifiers,
      maintenance: collection.maintenance,
    };
    const context = { tags: collection.tags, locations: () => [...collection.entities.values()].filter((entity) => entity.entityType.isLocation) };

    const [, entityId = ""] = /^\/api\/v1\/entities\/([^/]+)\/maintenance$/.exec(path) ?? [];
    const entity = collection.entities.get(entityId);
    if (entity && method === "GET") return { status: 200, body: collection.maintenance.filter((entry) => entry.itemID === entityId) };
    if (entity && method === "POST") return createRecord("maintenance", collection.maintenance, body, context, { itemID: entityId, itemName: entity.name });

    const [, kind = "", id] = /^\/api\/v1\/([a-z-]+)(?:\/([^/]+))?$/.exec(path) ?? [];
    const records = lists[kind];
    if (!records) return undefined;
    if (id) return handleRecord(method, kind, id, records, body, context);
    if (kind === "maintenance" && !query.get("status")) return { status: 500, body: { error: "Unknown Error" } };
    if (method === "GET") return { status: 200, body: records };
    return method === "POST" ? createRecord(kind, records, body, context) : undefined;
  };

  const handle = (req: MockHomeboxRequest, res: ServerResponse): void => {
    const failure = failures.findIndex((candidate) => candidate.method === req.method && candidate.path.test(req.path));
    if (failure >= 0) return json(res, failures.splice(failure, 1)[0]?.status ?? 500, { error: "Injected failure" });

    const tenant = req.headers["x-tenant"];
    if (tenant !== undefined && !UUID.test(String(tenant))) return json(res, 400, { error: "invalid X-Tenant header format" });
    const collection = tenant === undefined ? defaultCollection : collections.get(String(tenant));
    if (!collection) return json(res, 403, { error: "user does not have access to the requested tenant" });
    const { entities, entityTypes, tags } = collection;

    const body = (req.body ?? {}) as JsonObject;
    const route = `${req.method} ${req.path}`;
    if (route === "GET /api/v1/groups/all") return json(res, 200, [...collections.values()].map(({ id, name, currency }) => ({ id, name, currency })));
    if (route === "GET /api/v1/groups") return json(res, 200, { id: collection.id, name: collection.name, currency: collection.currency });
    if (route === "PUT /api/v1/groups") {
      if (!body.name || !body.currency) return json(res, 422, { error: "name and currency are required" });
      Object.assign(collection, { name: body.name, currency: body.currency });
      return json(res, 200, { id: collection.id, name: collection.name, currency: collection.currency });
    }
    if (route === "DELETE /api/v1/groups") {
      collections.delete(collection.id);
      return void res.writeHead(204).end();
    }
    if (route === "GET /api/v1/entity-types") return json(res, 200, entityTypes);
    if (route === "GET /api/v1/tags") return json(res, 200, tags);
    if (route === "GET /api/v1/users/self") return json(res, 200, { item: user });
    if (route === "PUT /api/v1/users/self") {
      if (!body.name || !body.email) return json(res, 500, { error: "Unknown Error" });
      user = { ...user, name: body.name, email: body.email };
      return json(res, 200, { item: user });
    }
    if (route === "GET /api/v1/users/self/settings") return json(res, 200, { item: settings });
    if (route === "PUT /api/v1/users/self/settings") {
      settings = body;
      return json(res, 200, { item: settings });
    }
    const answer = handleRecords(collection, req, body);
    if (answer) return answer.body === undefined ? void res.writeHead(answer.status).end() : json(res, answer.status, answer.body);
    if (route === "GET /api/v1/entities") return list(collection, req.query, res);
    if (route === "POST /api/v1/entities") return create(collection, body, res);

    const [, entityId = "", attachments, attachmentId] = /^\/api\/v1\/entities\/([^/]+)(\/attachments(?:\/([^/]+))?)?$/.exec(req.path) ?? [];
    const entity = entities.get(entityId);
    if (attachments) {
      // Homebox checks only that the attachment is in the collection, not that it belongs to the entity in the path.
      const owner = [...entities.values()].find((candidate) => candidate.attachments.some(({ id }) => id === attachmentId));
      const attachment = owner?.attachments.find((candidate) => candidate.id === attachmentId);
      if (entity && !attachmentId && req.method === "POST") return upload(entity, req, res);
      if (owner && attachment && req.method === "PUT") return replaceAttachment(owner, attachment, body, res);
      if (owner && attachment && req.method === "DELETE") {
        owner.attachments = owner.attachments.filter((other) => other !== attachment);
        return void res.writeHead(204).end();
      }
      if (attachment && req.method === "GET") return void res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(contents.get(attachment.id));
      return json(res, 404, { error: route });
    }
    if (entity && req.method === "GET") return json(res, 200, entity);
    if (entity && req.method === "PUT") return replace(collection, entity, body, res);
    if (entity && req.method === "DELETE") {
      entities.delete(entity.id);
      return void res.writeHead(204).end();
    }
    return json(res, 404, { error: route });
  };

  const byKind = (isLocation: boolean, collectionId = defaultCollection.id): FakeEntity[] =>
    [...(collections.get(collectionId)?.entities.values() ?? [])].filter((entity) => entity.entityType.isLocation === isLocation);
  return {
    ...await startMockHomebox(handle),
    entityTypes: defaultCollection.entityTypes,
    defaultCollectionId: defaultCollection.id,
    addCollection: (name) => addCollection(name).id,
    items: (collectionId) => byKind(false, collectionId),
    locations: (collectionId) => byKind(true, collectionId),
    addItem: ({ name, fields = [] }) => void Object.assign(add(defaultCollection, { name }, defaultCollection.entityTypes[0] as EntityType), { fields }),
    failNext: (method, path, status = 500) => void failures.push({ method, path, status }),
    loseNextUpload: () => void (uploadsToLose += 1),
    addPhotoBeforeNextUpload: (title, content) => void parallelPhotos.push({ title, content }),
  };
}

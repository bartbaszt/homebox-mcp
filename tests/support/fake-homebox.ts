import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

import { json, startMockHomebox, type MockHomeboxRequest, type MockHomeboxServer } from "./mock-homebox.js";

type JsonObject = Record<string, unknown>;

interface EntityType {
  id: string;
  name: string;
  isLocation: boolean;
  createdAt: string;
}

export interface FakeEntity extends JsonObject {
  id: string;
  name: string;
  archived: boolean;
  parent: { id: string; name: string } | null;
  entityType: EntityType;
  tags: Array<{ id: string; name: string }>;
  fields: JsonObject[];
}

interface Collection {
  id: string;
  name: string;
  entities: Map<string, FakeEntity>;
  tags: Array<{ id: string; name: string }>;
  entityTypes: EntityType[];
}

export interface FakeHomebox extends MockHomeboxServer {
  /** Entity types of the default collection. */
  entityTypes: EntityType[];
  defaultCollectionId: string;
  addCollection: (name: string) => string;
  items: (collectionId?: string) => FakeEntity[];
  locations: (collectionId?: string) => FakeEntity[];
  /** Fails the next request that matches, before it changes any data. */
  failNext: (method: string, path: RegExp, status?: number) => void;
  /** Answers the next upload with 201 but does not store the file, as Homebox v0.27.1 does when its database is busy. */
  loseNextUpload: () => void;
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
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Stateful in-memory Homebox with the semantics of v0.27.1: POST keeps core fields only, PUT replaces the whole entity,
 * and the X-Tenant header selects the collection (the default collection of the user without it).
 */
export async function startFakeHomebox(): Promise<FakeHomebox> {
  const failures: Array<{ method: string; path: RegExp; status: number }> = [];
  let uploadsToLose = 0;
  const collections = new Map<string, Collection>();
  const addCollection = (name: string): Collection => {
    const id = randomUUID();
    const collection: Collection = {
      id,
      name,
      entities: new Map(),
      tags: [],
      entityTypes: [
        { id: `item-type-of-${id}`, name: "Item", isLocation: false, createdAt: "2026-01-01T00:00:00Z" },
        { id: `location-type-of-${id}`, name: "Location", isLocation: true, createdAt: "2026-01-01T00:00:01Z" },
      ],
    };
    collections.set(id, collection);
    return collection;
  };
  const defaultCollection = addCollection("Default");

  const relations = ({ entities, tags }: Collection, body: JsonObject): Pick<FakeEntity, "parent" | "tags"> => {
    const parent = typeof body.parentId === "string" ? entities.get(body.parentId) : undefined;
    const tagIds = Array.isArray(body.tagIds) ? body.tagIds : [];
    return {
      parent: parent ? { id: parent.id, name: parent.name } : null,
      tags: tags.filter((tag) => tagIds.includes(tag.id)),
    };
  };

  const create = (collection: Collection, body: JsonObject, res: ServerResponse): void => {
    const { entities, entityTypes } = collection;
    const unknown = Object.keys(body).filter((name) => !CREATE_KEYS.has(name));
    if (unknown.length > 0) return json(res, 400, { error: `POST /entities would drop: ${unknown.join(", ")}` });
    if (typeof body.name !== "string" || !body.name) return json(res, 422, { error: "name is required" });
    const entityType = entityTypes.find((type) => (body.entityTypeId === undefined ? !type.isLocation : type.id === body.entityTypeId));
    if (!entityType) return json(res, 500, { error: "Unknown Error" });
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
    return json(res, 201, entity);
  };

  const replace = (collection: Collection, current: FakeEntity, body: JsonObject, res: ServerResponse): void => {
    const { entities, entityTypes } = collection;
    const unknown = Object.keys(body).filter((name) => !UPDATE_KEYS.has(name) && !(name in current));
    if (unknown.length > 0) return json(res, 400, { error: `PUT /entities would drop: ${unknown.join(", ")}` });
    if (typeof body.name !== "string" || !body.name) return json(res, 422, { error: "name is required" });
    const fields = (Array.isArray(body.fields) ? body.fields : []) as JsonObject[];
    if (fields.some((field) => field.type !== "text")) return json(res, 500, { error: "Unknown Error" });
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

  const list = ({ entities }: Collection, query: URLSearchParams, res: ServerResponse): void => {
    const unknown = [...query.keys()].filter((name) => !LIST_QUERY_KEYS.has(name));
    if (unknown.length > 0) return json(res, 400, { error: `GET /entities ignores: ${unknown.join(", ")}` });
    const q = query.get("q")?.toLowerCase();
    const fieldFilters = query.getAll("fields");
    const matching = [...entities.values()].filter((entity) => {
      if (entity.entityType.isLocation !== (query.get("isLocation") === "true")) return false;
      if (entity.archived && query.get("includeArchived") !== "true") return false;
      if (q && !JSON.stringify([entity.name, entity.description, entity.notes, entity.fields]).toLowerCase().includes(q)) return false;
      return fieldFilters.length === 0 || entity.fields.some((field) => fieldFilters.includes(`${String(field.name)}=${String(field.textValue)}`));
    });
    const page = Math.max(1, Number(query.get("page") ?? 1));
    const pageSize = Number(query.get("pageSize") ?? 100);
    const items = matching.slice((page - 1) * pageSize, page * pageSize).map((entity) => {
      const summary: JsonObject = { ...entity };
      for (const detail of ["fields", "attachments", "notes", "serialNumber"]) delete summary[detail];
      return summary;
    });
    return json(res, 200, { items, page, pageSize, total: matching.length });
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
    if (route === "GET /api/v1/groups/all") return json(res, 200, [...collections.values()].map(({ id, name }) => ({ id, name })));
    if (route === "GET /api/v1/groups") return json(res, 200, { id: collection.id, name: collection.name });
    if (route === "DELETE /api/v1/groups") {
      collections.delete(collection.id);
      return void res.writeHead(204).end();
    }
    if (route === "GET /api/v1/entity-types") return json(res, 200, entityTypes);
    if (route === "GET /api/v1/tags") return json(res, 200, tags);
    if (route === "POST /api/v1/tags") {
      const tag = { id: randomUUID(), name: String(body.name) };
      tags.push(tag);
      return json(res, 201, tag);
    }
    if (route === "GET /api/v1/entities") return list(collection, req.query, res);
    if (route === "POST /api/v1/entities") return create(collection, body, res);

    const [, entityId = "", attachments] = /^\/api\/v1\/entities\/([^/]+)(\/attachments)?$/.exec(req.path) ?? [];
    const entity = entities.get(entityId);
    if (entity && attachments && req.method === "POST") {
      if (uploadsToLose > 0) {
        uploadsToLose -= 1;
        return json(res, 201, entity);
      }
      const form = Object.fromEntries([...req.bodyText.matchAll(/name="(\w+)"\r\n\r\n([^\r\n]*)/g)].map(([, name, value]) => [name, value]));
      const attachment = { id: randomUUID(), title: form.name?.replaceAll("..", ""), type: form.type ?? "attachment", primary: form.primary === "true" };
      entity.attachments = [...(entity.attachments as JsonObject[]), attachment];
      return json(res, 201, entity);
    }
    if (attachments) return json(res, 404, { error: route });
    if (entity && req.method === "GET") return json(res, 200, entity);
    if (entity && req.method === "PUT") return replace(collection, entity, body, res);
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
    failNext: (method, path, status = 500) => void failures.push({ method, path, status }),
    loseNextUpload: () => void (uploadsToLose += 1),
  };
}

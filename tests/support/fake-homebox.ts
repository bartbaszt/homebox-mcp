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

export interface FakeHomebox extends MockHomeboxServer {
  entityTypes: EntityType[];
  items: () => FakeEntity[];
  locations: () => FakeEntity[];
  /** Fails the next request that matches, before it changes any data. */
  failNext: (method: string, path: RegExp, status?: number) => void;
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

/** Stateful in-memory Homebox with the entity semantics of v0.27.1: POST keeps core fields only, PUT replaces the whole entity. */
export async function startFakeHomebox(): Promise<FakeHomebox> {
  const entities = new Map<string, FakeEntity>();
  const tags: Array<{ id: string; name: string }> = [];
  const failures: Array<{ method: string; path: RegExp; status: number }> = [];
  const entityTypes: EntityType[] = [
    { id: "type-item", name: "Item", isLocation: false, createdAt: "2026-01-01T00:00:00Z" },
    { id: "type-location", name: "Location", isLocation: true, createdAt: "2026-01-01T00:00:01Z" },
  ];

  const relations = (body: JsonObject): Pick<FakeEntity, "parent" | "tags"> => {
    const parent = typeof body.parentId === "string" ? entities.get(body.parentId) : undefined;
    const tagIds = Array.isArray(body.tagIds) ? body.tagIds : [];
    return {
      parent: parent ? { id: parent.id, name: parent.name } : null,
      tags: tags.filter((tag) => tagIds.includes(tag.id)),
    };
  };

  const create = (body: JsonObject, res: ServerResponse): void => {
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
      ...relations(body),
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

  const replace = (current: FakeEntity, body: JsonObject, res: ServerResponse): void => {
    const unknown = Object.keys(body).filter((name) => !UPDATE_KEYS.has(name) && !(name in current));
    if (unknown.length > 0) return json(res, 400, { error: `PUT /entities would drop: ${unknown.join(", ")}` });
    if (typeof body.name !== "string" || !body.name) return json(res, 422, { error: "name is required" });
    const fields = (Array.isArray(body.fields) ? body.fields : []) as JsonObject[];
    if (fields.some((field) => field.type !== "text")) return json(res, 500, { error: "Unknown Error" });
    const scalars = Object.fromEntries(Object.entries(UPDATE_DEFAULTS).map(([name, fallback]) => [name, body[name] ?? fallback]));
    const updated: FakeEntity = {
      ...scalars,
      ...relations(body),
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

  const list = (query: URLSearchParams, res: ServerResponse): void => {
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

    const body = (req.body ?? {}) as JsonObject;
    const route = `${req.method} ${req.path}`;
    if (route === "GET /api/v1/entity-types") return json(res, 200, entityTypes);
    if (route === "GET /api/v1/tags") return json(res, 200, tags);
    if (route === "POST /api/v1/tags") {
      const tag = { id: randomUUID(), name: String(body.name) };
      tags.push(tag);
      return json(res, 201, tag);
    }
    if (route === "GET /api/v1/entities") return list(req.query, res);
    if (route === "POST /api/v1/entities") return create(body, res);

    const entity = entities.get(/^\/api\/v1\/entities\/([^/]+)$/.exec(req.path)?.[1] ?? "");
    if (entity && req.method === "GET") return json(res, 200, entity);
    if (entity && req.method === "PUT") return replace(entity, body, res);
    return json(res, 404, { error: route });
  };

  const byKind = (isLocation: boolean): FakeEntity[] => [...entities.values()].filter((entity) => entity.entityType.isLocation === isLocation);
  return {
    ...await startMockHomebox(handle),
    entityTypes,
    items: () => byKind(false),
    locations: () => byKind(true),
    failNext: (method, path, status = 500) => void failures.push({ method, path, status }),
  };
}

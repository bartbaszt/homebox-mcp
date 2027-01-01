import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { authHeader, HomeboxClient, mergeEntityForPut, publicHttpUrl } from "../../src/homebox-client.js";
import { normalizeHomeboxUrl } from "../../src/config.js";
import { HomeboxMcpError } from "../../src/errors.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

let mock: MockHomeboxServer | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  await mock?.close();
  mock = undefined;
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("Homebox client", () => {
  it("normalizes Homebox URLs", () => {
    expect(normalizeHomeboxUrl("homebox.example.com/")).toBe("https://homebox.example.com");
    expect(normalizeHomeboxUrl("http://localhost:7745/")).toBe("http://localhost:7745");
    expect(() => normalizeHomeboxUrl("")).toThrow(HomeboxMcpError);
  });

  it("does not double-prefix bearer tokens", () => {
    expect(authHeader("abc")).toBe("Bearer abc");
    expect(authHeader("Bearer abc")).toBe("Bearer abc");
  });

  it("logs in and refreshes using the returned token format", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "POST" && req.path === "/api/v1/users/login") {
        expect(req.body).toEqual({ username: "user@example.com", password: "secret", stayLoggedIn: true });
        json(res, 200, { token: "Bearer issued-token", expiresAt: "2030-01-01T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/users/refresh") {
        expect(req.headers.authorization).toBe("Bearer issued-token");
        json(res, 200, { raw: "Bearer refreshed-token" });
        return;
      }
      json(res, 404, { error: "not found" });
    });

    const client = new HomeboxClient(mock.url, 5_000, 1024, 1024);
    const login = await client.login("user@example.com", "secret");
    const refresh = await client.refresh(login.token);

    expect(login.token).toBe("Bearer issued-token");
    expect(refresh.token).toBe("Bearer refreshed-token");
  });

  it("logs out the current token on the Homebox server", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "POST" && req.path === "/api/v1/users/logout") {
        expect(req.headers.authorization).toBe("Bearer token");
        res.statusCode = 204;
        res.end();
        return;
      }
      json(res, 404, { error: "not found" });
    });
    const client = new HomeboxClient(mock.url, 5_000, 1024, 1024);
    await expect(client.logout("token")).resolves.toEqual(undefined);
  });

  it("merges full entity updates without losing fields, tags, or parentId", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/entity-1") {
        json(res, 200, currentEntity());
        return;
      }
      if (req.method === "PUT" && req.path === "/api/v1/entities/entity-1") {
        expect(req.headers.authorization).toBe("Bearer token");
        expect(req.body).toMatchObject({
          id: "entity-1",
          name: "Drill",
          description: "New description",
          parentId: "parent-1",
          tagIds: ["tag-1"],
        });
        const body = req.body as { fields: Array<{ type: string; name: string; textValue?: string }>; parent?: unknown; tags?: unknown; entityType?: unknown };
        expect(body.parent).toBeUndefined();
        expect(body.tags).toBeUndefined();
        expect(body.entityType).toBeUndefined();
        expect(body.fields).toEqual([
          { type: "text", name: "Keep", textValue: "old" },
          { type: "text", name: "Replace", textValue: "new" },
        ]);
        json(res, 200, req.body);
        return;
      }
      json(res, 404, { error: "not found" });
    });

    const client = new HomeboxClient(mock.url, 5_000, 1024, 1024);
    await client.updateItem("token", "entity-1", {
      description: "New description",
      fields: [{ name: "Replace", textValue: "new" }],
    });
  });

  it("keeps the current values of attachment fields that an update omits", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/entity-1") {
        return json(res, 200, {
          id: "entity-1",
          attachments: [
            { id: "att-0", title: "other.png", type: "photo", primary: false },
            { id: "att-1", title: "photo.png", type: "photo", primary: false },
            { id: "att-2", title: "manual.pdf", type: "manual", primary: false },
          ],
        });
      }
      if (req.method === "PUT") return json(res, 200, req.body);
      json(res, 404, { error: `${req.method} ${req.path}` });
    });

    const client = new HomeboxClient(mock.url, 5_000, 1024, 1024);
    await expect(client.updateEntityAttachment("token", "entity-1", "att-1", { primary: true })).resolves.toEqual({ title: "photo.png", type: "photo", primary: true });
    await expect(client.updateEntityAttachment("token", "entity-1", "att-2", { type: "receipt" })).resolves.toEqual({ title: "manual.pdf", type: "receipt", primary: false });
    await expect(client.updateEntityAttachment("token", "entity-1", "unknown", { type: "receipt" })).rejects.toMatchObject({ kind: "not_found" });
    expect(mock.requests.filter((request) => request.method === "PUT").map((request) => request.path)).toEqual([
      "/api/v1/entities/entity-1/attachments/att-1",
      "/api/v1/entities/entity-1/attachments/att-2",
    ]);
  });

  it("rejects generic requests outside /api/v1", async () => {
    const client = new HomeboxClient("http://127.0.0.1", 5_000, 1024, 1024);
    await expect(client.apiRequest("GET", "https://evil.example/api/v1/items", { token: "x" })).rejects.toThrow("Path must be relative");
    await expect(client.apiRequest("GET", "/admin", { token: "x" })).rejects.toThrow("Path must start with /api/v1/");
    await expect(client.apiRequest("GET", "/api/v1/../../admin", { token: "x" })).rejects.toThrow("Path must start with /api/v1/");
    await expect(client.apiRequest("GET", "/api/v1/%2e%2e/%2e%2e/admin", { token: "x" })).rejects.toThrow(/encoded/);
    await expect(client.apiRequest("GET", "/api/v1/..\\..\\admin", { token: "x" })).rejects.toThrow(/backslashes/);
  });

  it("blocks private external attachment redirects and mapped IPv6 photo targets", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/entity-1/attachments/att-external") {
        res.statusCode = 302;
        res.setHeader("location", "http://127.0.0.1:1/private");
        res.end();
        return;
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    const client = new HomeboxClient(mock.url, 5_000, 1024, 1024);

    await expect(client.downloadEntityAttachment("token", "entity-1", "att-external")).rejects.toThrow(/private|loopback/);
    expect(() => publicHttpUrl("http://[::ffff:7f00:1]/photo.jpg")).toThrow(/private|loopback/);
    expect(() => publicHttpUrl("http://[64:ff9b::7f00:1]/photo.jpg")).toThrow(/private|loopback/);
    expect(() => publicHttpUrl("http://[2002:7f00:1::]/photo.jpg")).toThrow(/private|loopback/);
    expect(() => publicHttpUrl("http://[fec0::1]/photo.jpg")).toThrow(/private|loopback/);
    expect(() => publicHttpUrl("http://[4000::1]/photo.jpg")).toThrow(/private|loopback/);
    expect(() => publicHttpUrl("http://[100:0:0:1::1]/photo.jpg")).toThrow(/private|loopback/);
    expect(publicHttpUrl("https://[2606:4700:4700::1111]/photo.jpg").hostname).toContain("2606:4700");
  });

  it("keeps the timeout active while reading a successful response body", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"ok":');
        return;
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    const client = new HomeboxClient(mock.url, 30, 1024, 1024);

    await expect(client.status()).rejects.toThrow(/timed out/);
  });

  it("confines local photo reads to an opt-in root and validates size and magic bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "homebox-mcp-photos-"));
    const outside = mkdtempSync(join(tmpdir(), "homebox-mcp-private-"));
    tempDirs.push(root, outside);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(root, "photo.png"), png);
    writeFileSync(join(root, "not-image.jpg"), "oauth-store-secret");
    writeFileSync(join(outside, "secret.png"), png);

    const disabled = new HomeboxClient("http://127.0.0.1", 5_000, 1024, 1024);
    await expect(disabled.readLocalPhotoFile(join(root, "photo.png"))).rejects.toThrow(/disabled/);

    const client = new HomeboxClient("http://127.0.0.1", 5_000, 1024, 1024, root);
    await expect(client.readLocalPhotoFile("photo.png")).resolves.toMatchObject({ contentType: "image/png", contentLength: 8, base64: png.toString("base64") });
    await expect(client.readLocalPhotoFile(join(outside, "secret.png"))).rejects.toThrow(/beneath/);
    await expect(client.readLocalPhotoFile("not-image.jpg", undefined, "image/jpeg")).rejects.toThrow(/recognized image/);

    const limited = new HomeboxClient("http://127.0.0.1", 5_000, 4, 1024, root);
    await expect(limited.readLocalPhotoFile("photo.png")).rejects.toThrow(/MAX_UPLOAD_BYTES/);
    await expect(client.validateBase64Photo(Buffer.from("not-an-image").toString("base64"), "photo.jpg", "image/jpeg")).rejects.toThrow(/recognized JPEG/);
  });

  it("paginates locations and GET-merges safe location updates", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities" && req.query.get("isLocation") === "true") {
        const page = Number(req.query.get("page"));
        return json(res, 200, page === 1
          ? { page: 1, pageSize: 500, total: 501, items: Array.from({ length: 500 }, (_, index) => ({ id: `loc-${index}`, name: `Location ${index}` })) }
          : { page: 2, pageSize: 500, total: 501, items: [{ id: "loc-500", name: "Location 500" }] });
      }
      if (req.method === "GET" && req.path === "/api/v1/entities/loc-1") {
        return json(res, 200, { id: "loc-1", name: "Old", parent: { id: "parent-1" }, tags: [{ id: "tag-1" }], fields: [{ id: "field-1", name: "Keep", type: "text", textValue: "yes" }] });
      }
      if (req.method === "PUT" && req.path === "/api/v1/entities/loc-1") {
        expect(req.body).toMatchObject({ id: "loc-1", name: "New", parentId: "parent-1", tagIds: ["tag-1"], fields: [{ id: "field-1", name: "Keep", type: "text", textValue: "yes" }] });
        return json(res, 200, req.body);
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    const client = new HomeboxClient(mock.url, 5_000, 1024, 1024);

    const locations = await client.listLocations("token") as { total: number; items: Array<{ id: string }> };
    expect(locations.total).toBe(501);
    expect(locations.items).toHaveLength(501);
    expect(locations.items.at(-1)).toMatchObject({ id: "loc-500" });
    await expect(client.updateItem("token", "loc-1", { name: "New" })).resolves.toMatchObject({ name: "New", parentId: "parent-1" });
  });

  it("pure merge helper preserves fields by name", () => {
    expect(
      mergeEntityForPut(currentEntity(), {
        fields: [{ name: "Replace", textValue: "new" }],
      }).fields,
    ).toEqual([
      { name: "Keep", textValue: "old" },
      { name: "Replace", textValue: "new" },
    ]);

    expect(
      mergeEntityForPut({ ...currentEntity(), fields: [{ id: "field-1", name: "Replace", type: "text", textValue: "old" }] }, {
        fields: [{ id: "field-conflict", name: "replace", type: "text", textValue: "new" }],
      }).fields,
    ).toEqual([{ id: "field-1", name: "replace", type: "text", textValue: "new" }]);

    expect(mergeEntityForPut({ ...currentEntity(), locationId: "loc-1" }, { notes: "Changed" }).locationId).toBe("loc-1");
    expect(mergeEntityForPut({ ...currentEntity(), locationId: "loc-1" }, { parentId: "shelf-1" }).locationId).toBeUndefined();
    expect(mergeEntityForPut({ ...currentEntity(), locationId: "loc-1" }, { parentId: "item-1", locationId: "loc-2" }).locationId).toBe("loc-2");
  });
});

function currentEntity() {
  return {
    id: "entity-1",
    name: "Drill",
    description: "Old description",
    quantity: 1,
    insured: false,
    archived: false,
    parent: { id: "parent-1", name: "Garage" },
    tags: [{ id: "tag-1", name: "Tool" }],
    fields: [
      { name: "Keep", textValue: "old" },
      { name: "Replace", textValue: "old" },
    ],
    entityType: { id: "type-1" },
  };
}

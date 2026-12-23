import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

const TOKEN = "Bearer test-token";

let mock: MockHomeboxServer;

beforeEach(async () => {
  mock = await startMockHomebox((req, res) => {
    if (!req.path.startsWith("/homebox/api/v1/")) return json(res, 404, { error: req.path });
    json(res, 200, { items: [] });
  });
});

afterEach(() => mock.close());

describe("Homebox behind a path of a reverse proxy", () => {
  it.each([["/homebox"], ["/homebox/"]])("sends every kind of request below %s", async (path) => {
    const client = new HomeboxClient(`${mock.url}${path}`, 5_000, 1024, 1024);

    await client.status();
    await client.listEntities(TOKEN, { q: "drill" });
    await client.apiRequest("GET", "/api/v1/tags?x=1", { token: TOKEN });
    await client.downloadEntityAttachment(TOKEN, "entity-1", "att-1");

    expect(mock.requests.map((request) => request.path)).toEqual([
      "/homebox/api/v1/status",
      "/homebox/api/v1/entities",
      "/homebox/api/v1/tags",
      "/homebox/api/v1/entities/entity-1/attachments/att-1",
    ]);
    expect(mock.requests[1]?.query.get("q")).toBe("drill");
    expect(mock.requests[2]?.query.get("x")).toBe("1");
  });

  it("still refuses API paths outside /api/v1", async () => {
    const client = new HomeboxClient(`${mock.url}/homebox`, 5_000, 1024, 1024);

    await expect(client.apiRequest("GET", "/api/v1/../../admin", { token: TOKEN })).rejects.toThrow();
    expect(mock.requests).toEqual([]);
  });
});

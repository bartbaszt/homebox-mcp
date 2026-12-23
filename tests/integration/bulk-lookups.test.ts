import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";
import { upsertItemsBulk } from "../../src/workflows.js";
import { startFakeHomebox, type FakeHomebox } from "../support/fake-homebox.js";

const TOKEN = "Bearer token";

let homebox: FakeHomebox;
let client: HomeboxClient;

beforeEach(async () => {
  homebox = await startFakeHomebox();
  client = new HomeboxClient(homebox.url, 5_000, 1024, 1024);
});

afterEach(() => homebox.close());

const lookups = () => ({
  tags: homebox.requests.filter((request) => request.method === "GET" && request.path === "/api/v1/tags").length,
  locations: homebox.requests.filter((request) => request.method === "GET" && request.path === "/api/v1/entities" && request.query.get("isLocation") === "true").length,
});
const importItems = (names: string[], dryRun = false) =>
  upsertItemsBulk(client, TOKEN, {
    createMissingTags: true,
    createMissingLocation: true,
    dryRun,
    items: names.map((name) => ({ name, labels: ["Tools", name], locationName: "House/Garage" })),
  });

describe("tag and location lists in a bulk call", () => {
  it("reads both lists once and reuses what the call created", async () => {
    const result = await importItems(["Drill", "Saw", "Hammer"]);

    expect(result.errors).toEqual([]);
    expect(lookups()).toEqual({ tags: 1, locations: 1 });
    expect(homebox.locations().map((location) => location.name).sort()).toEqual(["Garage", "House"]);
    expect(homebox.requests.filter((request) => request.method === "POST" && request.path === "/api/v1/tags")).toHaveLength(4);
    for (const item of homebox.items()) {
      expect(item.tags.map((tag) => tag.name).sort()).toEqual([item.name, "Tools"].sort());
      expect(item.parent?.name).toBe("Garage");
    }
  });

  it("reads the lists again in the next call", async () => {
    await importItems(["Drill"]);
    await importItems(["Saw"]);

    expect(lookups()).toEqual({ tags: 2, locations: 2 });
  });

  it("reports missing tags and locations for every entry of a dry run", async () => {
    const result = await importItems(["Drill", "Saw"], true);

    expect(result.created).toHaveLength(2);
    for (const entry of result.created) expect(entry).toMatchObject({ tags: { toCreate: expect.arrayContaining(["Tools"]) as string[] } });
    expect(homebox.requests.every((request) => request.method === "GET")).toBe(true);
  });

  it("reads a list again after a failed read", async () => {
    homebox.failNext("GET", /\/tags$/);
    const result = await importItems(["Drill", "Saw"]);

    expect(result.errors).toHaveLength(1);
    expect(homebox.items().map((item) => item.name)).toEqual(["Saw"]);
  });
});

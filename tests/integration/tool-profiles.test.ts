import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig, type AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { disabledGroups, ineffectiveIncludes, selectTools, type ToolSelectionOptions } from "../../src/tool-catalog.js";

const STANDARD = [
  "login", "logout",
  "list_items", "get_item", "create_item", "update_item", "delete_item", "upsert_items_bulk", "list_custom_fields",
  "list_locations", "create_location", "update_location", "delete_location",
  "list_tags", "resolve_tags",
  "upload_attachment", "download_attachment", "delete_attachment", "set_primary_photo",
  "list_maintenance", "create_maintenance_entry", "update_maintenance_entry", "delete_maintenance_entry",
  "get_statistics",
  "list_collections",
];
const EXTENDED_EXTRA = [
  "get_item_path", "duplicate_item", "search_from_barcode",
  "resolve_location", "list_location_tree",
  "update_tag", "delete_tag",
  "create_external_attachment", "update_attachment", "cleanup_duplicate_photos",
  "import_inventory_csv", "export_inventory_csv",
  "list_entity_types", "list_templates", "create_item_from_template",
  "run_inventory_action",
  "api_request",
];
const ATTACHMENTS = [
  "login", "logout", "register_token", "refresh_session",
  "list_attachments", "upload_attachment", "download_attachment", "delete_attachment", "set_primary_photo",
  "create_external_attachment", "update_attachment", "cleanup_duplicate_photos",
];

const env = { HOMEBOX_BASE_URL: "http://127.0.0.1:9999", HOMEBOX_MCP_TRANSPORT: "stdio" } as NodeJS.ProcessEnv;

let started: StartedServer | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await started?.close();
  started = undefined;
});

describe("tool profiles", () => {
  it("contains exactly the agreed tools", () => {
    expect(sorted({ profile: "standard" })).toEqual([...STANDARD].sort());
    expect(sorted({ profile: "extended" })).toEqual([...STANDARD, ...EXTENDED_EXTRA].sort());
    expect(sorted({ profile: "attachments" })).toEqual([...ATTACHMENTS].sort());
    expect(sorted({ profile: "none" })).toEqual([]);
  });

  it("makes every level contain the previous one", () => {
    const extended = selectTools({ profile: "extended" });
    const full = selectTools({ profile: "full" });
    for (const name of selectTools({ profile: "standard" })) expect(extended, name).toContain(name);
    for (const name of extended) expect(full, name).toContain(name);
    for (const name of selectTools({ profile: "attachments" })) expect(full, name).toContain(name);
  });

  it.each<[string, ToolSelectionOptions, [number, number, number]]>([
    ["no switch", {}, [25, 42, 91]],
    ["read-only", { readOnly: true }, [12, 20, 38]],
    ["no destructive tools", { allowDestructive: false }, [21, 35, 73]],
    ["no external URLs", { allowExternalUrls: false }, [25, 41, 86]],
    ["OAuth connection", { oauthConnection: true }, [23, 40, 87]],
  ])("keeps the documented size with %s", (_label, options, sizes) => {
    const profiles = ["standard", "extended", "full"] as const;
    expect(profiles.map((profile) => selectTools({ ...options, profile }).size)).toEqual(sizes);
  });

  it("uses standard by default and reports it", async () => {
    started = await startServer(testConfig());
    const health = await fetch(new URL("/health", started.url));
    expect(await health.json()).toMatchObject({ toolProfile: "standard", allowDestructive: true });

    expect((await listedNames(started.url)).sort()).toEqual(STANDARD.map((name) => `homebox_${name}`).sort());
    expect(loadConfig(env).toolProfile).toBe("standard");
  });

  it("rejects an unknown profile and names the replacement of core", () => {
    expect(() => loadConfig({ ...env, HOMEBOX_MCP_TOOL_PROFILE: "bogus" })).toThrow(/must be one of: standard, extended, full, attachments, none\.$/);
    expect(() => loadConfig({ ...env, HOMEBOX_MCP_TOOL_PROFILE: "core" })).toThrow(/core profile was removed in 0\.6\.0: use 'standard'/);
    expect(loadConfig({ ...env, HOMEBOX_MCP_TOOL_PROFILE: "extended" }).toolProfile).toBe("extended");
  });
});

describe("tool exceptions", () => {
  it("adds and removes tools and groups", async () => {
    const config = loadConfig({
      ...env,
      HOMEBOX_MCP_TOOLS_INCLUDE: "group:templates, homebox_status",
      HOMEBOX_MCP_TOOLS_EXCLUDE: "group:maintenance,get_statistics",
    });
    started = await startServer({ ...testConfig(), toolsInclude: config.toolsInclude, toolsExclude: config.toolsExclude });
    const names = await listedNames(started.url);

    for (const name of ["list_templates", "get_template", "create_template", "update_template", "delete_template", "create_item_from_template", "status"]) {
      expect(names).toContain(`homebox_${name}`);
    }
    expect(names.filter((name) => /maintenance|statistics/.test(name))).toEqual([]);
    expect(names).toHaveLength(25 + 7 - 5);
  });

  it("lets exclude win over include", () => {
    const names = selectTools({ profile: "none", include: ["group:tags"], exclude: ["delete_tag"] });
    expect([...names].sort()).toEqual(["list_tags", "resolve_tags", "update_tag"]);
  });

  it("lets the safety switches win over include and warns about it", async () => {
    const options: ToolSelectionOptions = { include: ["delete_tag", "group:notifiers", "status"], readOnly: true };
    const names = selectTools(options);
    expect(names).not.toContain("delete_tag");
    expect(names).not.toContain("create_notifier");
    // A group that still offers something is not reported.
    expect(names).toContain("list_notifiers");
    expect(ineffectiveIncludes(options)).toEqual([{ entry: "delete_tag", reason: "HOMEBOX_MCP_READ_ONLY=true" }]);

    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const console = vi.spyOn(globalThis.console, "error").mockReturnValue(undefined);
    started = await startServer({ ...testConfig(), toolsInclude: options.include, readOnly: true });
    const logged = [...stderr.mock.calls, ...console.mock.calls].map((call) => String(call[0])).join("\n");
    expect(logged).toContain("tool_include_ignored");
    expect(logged).toContain("delete_tag");
    expect(logged).toContain("HOMEBOX_MCP_READ_ONLY=true");
  });

  it.each([
    ["HOMEBOX_MCP_TOOLS_INCLUDE", "homebox_list_entities", /HOMEBOX_MCP_TOOLS_INCLUDE names homebox_list_entities, which was replaced in 0\.6\.0\. Use homebox_list_items/],
    ["HOMEBOX_MCP_TOOLS_EXCLUDE", "ensure_primary_photo", /Use homebox_set_primary_photo/],
    ["HOMEBOX_MCP_TOOLS_INCLUDE", "action_set_primary_photos", /Use homebox_set_primary_photo/],
    ["HOMEBOX_MCP_TOOLS_EXCLUDE", "delete_itme", /HOMEBOX_MCP_TOOLS_EXCLUDE names an unknown tool 'delete_itme'/],
    ["HOMEBOX_MCP_TOOLS_INCLUDE", "group:printers", /unknown group 'printers'\. Groups: .*labels/],
    ["HOMEBOX_MCP_TOOLS_INCLUDE", "constructor", /unknown tool 'constructor'/],
  ])("stops the start when %s has %s", (key, value, message) => {
    expect(() => loadConfig({ ...env, [key]: value })).toThrow(message);
  });

  it("needs include with the empty profile", () => {
    expect(() => loadConfig({ ...env, HOMEBOX_MCP_TOOL_PROFILE: "none" })).toThrow(/none needs HOMEBOX_MCP_TOOLS_INCLUDE/);
    expect(loadConfig({ ...env, HOMEBOX_MCP_TOOL_PROFILE: "none", HOMEBOX_MCP_TOOLS_INCLUDE: "list_items" }).toolsInclude).toEqual(["list_items"]);
  });

  it("names the groups that the operator can add, without those hidden by a safety switch", async () => {
    expect(disabledGroups({ profile: "extended" })).toEqual(["members", "backup", "notifiers", "account", "labels", "server"]);
    expect(disabledGroups({ profile: "full" })).toEqual([]);
    expect(disabledGroups({ profile: "standard", readOnly: true })).toContain("templates");
    expect(disabledGroups({ profile: "standard", readOnly: true })).not.toContain("actions");

    started = await startServer(testConfig());
    const client = await connect(started.url);
    expect(client.getInstructions()).toMatch(/Not enabled on this server: .*templates.*HOMEBOX_MCP_TOOLS_INCLUDE=group:<name>/);
    await client.close();
  });
});

function sorted(options: ToolSelectionOptions): string[] {
  return [...selectTools(options)].sort();
}

async function listedNames(url: string): Promise<string[]> {
  const client = await connect(url);
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  await client.close();
  return names;
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: "homebox-tool-profile-test", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

function testConfig(): AppConfig {
  return {
    homeboxBaseUrl: "http://127.0.0.1:9999",
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

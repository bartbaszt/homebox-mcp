import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { toSafeError } from "../../src/errors.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;

afterEach(async () => {
  await started?.close();
  await mock?.close();
  started = undefined;
  mock = undefined;
});

describe("MCP tool contracts", () => {
  it("publishes strict input schemas and the hints that clients use for approvals", async () => {
    const { client } = await connectClient();
    const listed = await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema);
    const tools = listed.tools as unknown as ListedTool[];

    for (const entry of tools) expect(entry.inputSchema.additionalProperties, entry.name).toBe(false);

    const create = tool(tools, "homebox_create_item").inputSchema;
    expect(create.required).toEqual(["name"]);
    expect(create.properties?.quantity?.minimum).toBe(0);

    const update = tool(tools, "homebox_update_item");
    expect(update.inputSchema.required).toEqual(["itemId", "patch"]);
    expect(nestedObjectSchema(update.inputSchema, "patch").additionalProperties).toBe(false);
    expect(update.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });

    for (const name of ["api_request", "import_inventory_csv", "reset_password", "revoke_all_tokens"]) {
      expect(tool(tools, `homebox_${name}`).annotations?.destructiveHint, name).toBe(true);
    }
    expect(tool(tools, "homebox_set_primary_photo").annotations?.destructiveHint).toBe(false);
    // MCP clients treat a missing hint as destructive, although a download never overwrites a file.
    expect(tool(tools, "homebox_download_attachment").annotations?.destructiveHint).toBe(false);

    const exportDownload = tool(tools, "homebox_download_collection_export");
    expect(exportDownload.inputSchema.required).toContain("exportId");
    expect(exportDownload.outputSchema?.required).toContain("exportId");

    await client.close();
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["the body parameter of version 0.5", "homebox_create_item", { body: { name: "Drill" } }],
    ["an unknown item field", "homebox_create_item", { name: "Drill", currency: "EUR" }],
    ["an unknown field in a patch", "homebox_update_item", { itemId: "entity-1", patch: { fields: [] } }],
    ["an empty patch", "homebox_update_item", { itemId: "entity-1", patch: {} }],
    ["an unknown field in a bulk entry", "homebox_upsert_items_bulk", { items: [{ name: "Drill", locationOverrideId: "loc-1" }] }],
    ["an edit without a change", "homebox_update_tag", { tagId: "tag-1" }],
  ])("rejects %s before Homebox", async (_case, name, args) => {
    let homeboxRequests = 0;
    const { client } = await connectClient(() => { homeboxRequests += 1; });

    const result = await client.callTool({ name, arguments: { token: "Bearer test-token", ...args } });

    expect(result.isError).toBe(true);
    expect(homeboxRequests).toBe(0);
    await client.close();
  });

  it("returns the reason of an error from a tool with an output schema", async () => {
    const { client } = await connectClient();
    // The client checks results against the output schemas that it has listed.
    await client.listTools();

    const result = await client.callTool({ name: "homebox_list_collections", arguments: { token: "Bearer test-token" } });

    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Homebox API error (500)") as string }] });
    await client.close();
  });

  it("sanitizes filesystem and unknown errors", () => {
    const path = "C:\\private\\photos\\secret.jpg";
    const missing = Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT", path });

    const safeMissing = toSafeError(missing);
    expect(safeMissing).toEqual({
      kind: "validation",
      message: "Local file was not found. Check filePath and HOMEBOX_MCP_LOCAL_FILE_ROOT.",
    });
    expect(JSON.stringify(safeMissing)).not.toContain(path);
    expect(toSafeError(new Error(`unexpected failure at ${path}`))).toEqual({
      kind: "internal",
      message: "Unexpected internal error.",
    });
  });
});

type JsonSchema = {
  additionalProperties?: boolean;
  minimum?: number;
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

type ListedTool = {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

function tool(tools: ListedTool[], name: string): ListedTool {
  const found = tools.find((entry) => entry.name === name);
  expect(found, `Missing tool ${name}`).toBeDefined();
  return found!;
}

function nestedObjectSchema(schema: JsonSchema, property: string): JsonSchema {
  const nested = schema.properties?.[property];
  expect(nested, `Missing schema property ${property}`).toBeDefined();
  return nested!;
}

async function connectClient(onHomeboxRequest?: () => void): Promise<{ client: Client }> {
  mock = await startMockHomebox((req, res) => {
    onHomeboxRequest?.();
    json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
  });
  started = await startServer(testConfig(mock.url, "mcp-secret"));

  const client = new Client({ name: "homebox-tool-contract-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { Authorization: "Bearer mcp-secret" } },
  });
  await client.connect(transport);
  return { client };
}

function testConfig(homeboxBaseUrl: string, apiToken: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    apiToken,
    toolProfile: "full",
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

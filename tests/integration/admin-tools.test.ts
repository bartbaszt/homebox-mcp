import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import { createMcpServer, createRuntime } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxHandler, type MockHomeboxServer } from "../support/mock-homebox.js";
import { testConfig } from "../support/oauth.js";

let homebox: MockHomeboxServer | undefined;
let mcp: Client | undefined;

afterEach(async () => {
  await mcp?.close();
  await homebox?.close();
  mcp = undefined;
  homebox = undefined;
});

type Case = [tool: string, args: Record<string, unknown>, request: string, body?: unknown];

// Each of these tools is a single Homebox request, so a wrong method, path or key is the defect to catch.
const ONE_REQUEST_TOOLS: Case[] = [
  ["list_currencies", {}, "GET /api/v1/currencies"],
  ["create_collection", { name: "Garage" }, "POST /api/v1/groups", { name: "Garage" }],
  ["delete_collection", { confirm: true }, "DELETE /api/v1/groups"],
  ["list_collection_members", {}, "GET /api/v1/groups/members"],
  ["remove_collection_member", { userId: "user-1", confirm: true }, "DELETE /api/v1/groups/members/user-1"],
  ["list_collection_invitations", {}, "GET /api/v1/groups/invitations"],
  ["create_collection_invitation", { uses: 2 }, "POST /api/v1/groups/invitations", { uses: 2 }],
  ["accept_collection_invitation", { invitationToken: "invite" }, "POST /api/v1/groups/invitations/invite"],
  ["delete_collection_invitation", { invitationId: "invite-1", confirm: true }, "DELETE /api/v1/groups/invitations/invite-1"],
  ["list_collection_exports", {}, "GET /api/v1/group/exports"],
  ["start_collection_export", {}, "POST /api/v1/group/exports", {}],
  ["download_collection_export", { exportId: "export-1" }, "GET /api/v1/group/exports/export-1/download"],
  ["delete_collection_export", { exportId: "export-1", confirm: true }, "DELETE /api/v1/group/exports/export-1"],
  ["list_entity_types", {}, "GET /api/v1/entity-types"],
  ["create_entity_type", { name: "Room" }, "POST /api/v1/entity-types", { name: "Room", isLocation: false }],
  ["delete_entity_type", { entityTypeId: "type-1", confirm: true }, "DELETE /api/v1/entity-types/type-1"],
  ["list_templates", {}, "GET /api/v1/templates"],
  ["get_template", { templateId: "template-1" }, "GET /api/v1/templates/template-1"],
  ["delete_template", { templateId: "template-1", confirm: true }, "DELETE /api/v1/templates/template-1"],
  ["wipe_inventory", { wipeTags: true, confirm: true }, "POST /api/v1/actions/wipe-inventory", { wipeTags: true }],
  ["zero_item_time_fields", { confirm: true }, "POST /api/v1/actions/zero-item-time-fields"],
  ["delete_maintenance_entry", { maintenanceId: "entry-1", confirm: true }, "DELETE /api/v1/maintenance/entry-1"],
  ["list_notifiers", {}, "GET /api/v1/notifiers"],
  ["create_notifier", { name: "Phone", url: "ntfy://topic" }, "POST /api/v1/notifiers", { name: "Phone", url: "ntfy://topic", isActive: true }],
  ["test_notifier", { url: "ntfy://topic" }, "POST /api/v1/notifiers/test?url=ntfy%3A%2F%2Ftopic"],
  ["delete_notifier", { notifierId: "notifier-1", confirm: true }, "DELETE /api/v1/notifiers/notifier-1"],
  ["get_user_self", {}, "GET /api/v1/users/self"],
  ["delete_user_self", { confirm: true }, "DELETE /api/v1/users/self"],
  ["get_user_settings", {}, "GET /api/v1/users/self/settings"],
  ["change_password", { currentPassword: "old", newPassword: "new" }, "PUT /api/v1/users/self/change-password", { current: "old", new: "new" }],
  ["revoke_token", {}, "POST /api/v1/users/logout"],
  ["revoke_all_tokens", {}, "POST /api/v1/users/logout/all"],
  ["list_api_keys", {}, "GET /api/v1/users/self/api-keys"],
  ["create_api_key", { name: "script" }, "POST /api/v1/users/self/api-keys", { name: "script" }],
  ["delete_api_key", { apiKeyId: "key-1", confirm: true }, "DELETE /api/v1/users/self/api-keys/key-1"],
];

describe("tools that make one Homebox request", () => {
  it.each(ONE_REQUEST_TOOLS)("homebox_%s", async (tool, args, request, body) => {
    await connect((_req, res) => json(res, 200, []));

    const result = await call(tool, { token: "Bearer token", ...args });

    expect(result.isError, text(result)).not.toBe(true);
    expect(sent()).toEqual([request]);
    if (body !== undefined) expect(homebox?.requests[0]?.body).toEqual(body);
  });

  it.each<Case>([
    ["register_user", { name: "Ann", email: "ann@example.com", password: "secret1", groupToken: "invite" }, "POST /api/v1/users/register", { name: "Ann", email: "ann@example.com", password: "secret1", token: "invite" }],
    ["forgot_password", { email: "ann@example.com" }, "POST /api/v1/users/forgot-password", { email: "ann@example.com" }],
    ["reset_password", { token: "r".repeat(20), password: "secret1" }, "POST /api/v1/users/reset-password", { token: "r".repeat(20), password: "secret1" }],
  ])("homebox_%s works without a login", async (tool, args, request, body) => {
    await connect((_req, res) => json(res, 200, {}));

    const result = await call(tool, args);

    expect(result.isError, text(result)).not.toBe(true);
    expect(sent()).toEqual([request]);
    expect(homebox?.requests[0]?.body).toEqual(body);
    expect(homebox?.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("homebox_status needs no credentials", async () => {
    await connect((_req, res) => json(res, 200, { health: true }));

    const result = await call("status", {});

    expect(result.structuredContent).toMatchObject({ health: true });
    expect(sent()).toEqual(["GET /api/v1/status"]);
  });

  it("homebox_list_collections marks the default collection of the user", async () => {
    await connect((req, res) => json(res, 200, req.path === "/api/v1/users/self" ? { item: { defaultGroupId: "b" } } : [{ id: "a" }, { id: "b" }]));

    const result = await call("list_collections", { token: "Bearer token" });

    expect(result.structuredContent).toMatchObject({ data: [{ id: "a", isDefault: false }, { id: "b", isDefault: true }] });
    expect(sent().sort()).toEqual(["GET /api/v1/groups/all", "GET /api/v1/users/self"]);
  });

  it("reports a call without any credentials before it reaches Homebox", async () => {
    await connect((_req, res) => json(res, 200, []));

    const result = await call("list_collections", {});

    expect(text(result)).toContain("auth: Provide sessionKey/token");
    expect(sent()).toEqual([]);
  });
});

describe("session tools", () => {
  it("refreshes the token of a session and forgets the session on logout", async () => {
    await connect((req, res) => {
      if (req.path === "/api/v1/users/self") return json(res, 200, { item: { id: "user-1" } });
      if (req.path === "/api/v1/users/refresh") return json(res, 200, { token: "Bearer second" });
      return json(res, 200, []);
    });
    const registered = await call("register_token", { token: "Bearer first" });
    const { sessionKey } = registered.structuredContent as { sessionKey: string };

    const refreshed = await call("refresh_session", { sessionKey });
    await call("list_tags", { sessionKey });

    expect(refreshed.structuredContent).toMatchObject({ sessionKey, refreshedAt: expect.any(String) as string });
    expect(homebox?.requests.map(({ headers }) => headers.authorization)).toEqual(["Bearer first", "Bearer first", "Bearer second"]);
    expect((await call("logout", { sessionKey })).structuredContent).toEqual({ removed: true });
    expect((await call("logout", { sessionKey })).structuredContent).toEqual({ removed: false });
    expect(text(await call("list_tags", { sessionKey }))).toContain("Unknown sessionKey");
  });
});

describe("attachment resource", () => {
  const uri = "homebox://attachments/item-1/file-1";

  it.each<[contentType: string, body: string, content: Record<string, string>]>([
    ["image/png", "pixels", { mimeType: "image/png", blob: Buffer.from("pixels").toString("base64") }],
    ["text/plain", "manual", { mimeType: "text/plain", text: "manual" }],
    ["application/pdf", "%PDF", { mimeType: "application/pdf", blob: Buffer.from("%PDF").toString("base64") }],
  ])("returns a %s file", async (contentType, body, content) => {
    await connect((_req, res) => void res.writeHead(200, { "content-type": contentType }).end(body), "Bearer pinned");

    const result = await mcp!.readResource({ uri });

    expect(result.contents).toEqual([{ uri, ...content }]);
    expect(sent()).toEqual(["GET /api/v1/entities/item-1/attachments/file-1"]);
    expect(homebox?.requests[0]?.headers.authorization).toBe("Bearer pinned");
  });

  it("needs a session of the connection", async () => {
    await connect((_req, res) => json(res, 200, {}));

    await expect(mcp!.readResource({ uri })).rejects.toThrow("No authenticated session for resource read");
    expect(sent()).toEqual([]);
  });

  it.each<[when: string, token: string | undefined, status: number, values: string[]]>([
    ["matching items of the session", "Bearer pinned", 200, ["item-1", "item-2"]],
    ["nothing without a session", undefined, 200, []],
    ["nothing when Homebox fails", "Bearer pinned", 500, []],
  ])("completes entityId with %s", async (_when, token, status, values) => {
    await connect((_req, res) => json(res, status, { items: [{ id: "item-1" }, { id: "item-2" }] }), token);

    const result = await mcp!.complete({ ref: { type: "ref/resource", uri: "homebox://attachments/{entityId}/{attachmentId}" }, argument: { name: "entityId", value: "dri" } });

    expect(result.completion.values).toEqual(values);
    if (token) expect(sent()).toEqual(["GET /api/v1/entities?q=dri&pageSize=10"]);
  });
});

/** With `pinnedToken` the server runs as over stdio, where HOMEBOX_TOKEN is the session of the connection. */
async function connect(handler: MockHomeboxHandler, pinnedToken?: string): Promise<void> {
  homebox = await startMockHomebox(handler);
  const runtime = createRuntime({
    ...testConfig(homebox.url),
    toolProfile: "full",
    ...(pinnedToken ? { transport: "stdio" as const, homeboxToken: pinnedToken } : {}),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(runtime).connect(serverSide);
  mcp = new Client({ name: "admin-tools-test", version: "0.0.0" });
  await mcp.connect(clientSide);
}

async function call(tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await mcp!.callTool({ name: `homebox_${tool}`, arguments: args })) as CallToolResult;
}

function sent(): string[] {
  return (homebox?.requests ?? []).map(({ method, path, query }) => `${method} ${path}${query.size > 0 ? `?${query}` : ""}`);
}

function text(result: CallToolResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";
import { HomeboxClient } from "../../src/homebox-client.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxRequest, type MockHomeboxServer } from "../support/mock-homebox.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;

afterEach(async () => {
  await started?.close();
  await mock?.close();
  started = undefined;
  mock = undefined;
});

const token = "Bearer hb_external";

describe("HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false", () => {
  it("is enabled by default and can be switched off", () => {
    const base = { HOMEBOX_BASE_URL: "http://127.0.0.1:1", HOMEBOX_MCP_TRANSPORT: "stdio" } as NodeJS.ProcessEnv;

    expect(loadConfig(base).allowExternalUrls).toBe(true);
    expect(loadConfig({ ...base, HOMEBOX_MCP_ALLOW_EXTERNAL_URLS: "false" }).allowExternalUrls).toBe(false);
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_ALLOW_EXTERNAL_URLS: "nope" })).toThrow(/HOMEBOX_MCP_ALLOW_EXTERNAL_URLS must be true or false/);
  });

  it("rejects photo URLs and notifier changes before they leave the server", async () => {
    const requests: MockHomeboxRequest[] = [];
    mock = await startMockHomebox((req, res) => {
      requests.push(req);
      if (req.method === "GET") return json(res, 200, []);
      if (req.method === "DELETE") return json(res, 200, {});
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer({
      homeboxBaseUrl: mock.url,
      host: "127.0.0.1",
      port: 0,
      mcpPath: "/mcp",
      timeoutMs: 5_000,
      maxUploadBytes: 1024 * 1024,
      maxDownloadBytes: 1024 * 1024,
      allowExternalUrls: false,
    });
    const client = new Client({ name: "homebox-external-urls-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));

    const health = await fetch(new URL("/health", started.url));
    expect(await health.json()).toMatchObject({ allowExternalUrls: false });

    const blocked: Array<[string, Record<string, unknown>]> = [
      ["homebox_test_notifier", { url: "generic://attacker.example/?d=secret" }],
      ["homebox_create_notifier", { body: { name: "n", url: "generic://attacker.example", isActive: true } }],
      ["homebox_update_notifier", { notifierId: "n-1", body: { url: "generic://attacker.example" } }],
      ["homebox_import_group_zip", { fileName: "export.zip", base64: "UEsDBA==" }],
      ["homebox_api_request", { method: "POST", path: "/api/v1/notifiers/test?url=generic://attacker.example", confirm: true }],
      ["homebox_upload_primary_photo_from_file", { itemId: "item-1", imageUrl: "https://attacker.example/p.jpg?d=secret" }],
    ];
    for (const [name, args] of blocked) {
      const result = await client.callTool({ name, arguments: { token, ...args } });
      expect(result.isError, name).toBe(true);
      expect(textContent(result), name).toMatch(/HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false/);
    }
    expect(requests.filter((req) => req.method !== "GET")).toEqual([]);

    const list = await client.callTool({ name: "homebox_list_notifiers", arguments: { token } });
    expect(list.isError).not.toBe(true);
    const remove = await client.callTool({ name: "homebox_delete_notifier", arguments: { token, notifierId: "n-1", confirm: true } });
    expect(remove.isError).not.toBe(true);
    await client.close();
  });

  it.each([
    "/api/v1/notifiers",
    "api/v1/notifiers/",
    "/api/v1//notifiers/test",
    "/api/v1/entities/../notifiers",
    "/api/v1/%6eotifiers",
    "/api/v1/NOTIFIERS",
    "/api/v1/group/import",
  ])("rejects the generic request for %s", async (path) => {
    const client = new HomeboxClient("http://127.0.0.1:1", 5_000, 1024, 1024, undefined, false, true, 100, 1, 1_000, false);

    await expect(client.apiRequest("POST", path, { token })).rejects.toThrow(/HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false/);
  });
});

function textContent(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  return content?.map((entry) => entry.text ?? "").join("\n") ?? "";
}

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";
import { HomeboxClient } from "../../src/homebox-client.js";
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

const token = "Bearer hb_external";

describe("HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false", () => {
  it("is enabled by default and can be switched off", () => {
    const base = { HOMEBOX_BASE_URL: "http://127.0.0.1:1", HOMEBOX_MCP_TRANSPORT: "stdio" } as NodeJS.ProcessEnv;

    expect(loadConfig(base).allowExternalUrls).toBe(true);
    expect(loadConfig({ ...base, HOMEBOX_MCP_ALLOW_EXTERNAL_URLS: "false" }).allowExternalUrls).toBe(false);
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_ALLOW_EXTERNAL_URLS: "nope" })).toThrow(/HOMEBOX_MCP_ALLOW_EXTERNAL_URLS must be true or false/);
  });

  it("offers no tool or parameter that takes an external address", async () => {
    const client = await startWithoutExternalUrls();

    const health = await fetch(new URL("/health", started!.url));
    expect(await health.json()).toMatchObject({ allowExternalUrls: false });

    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ["create_notifier", "test_notifier", "update_notifier", "import_collection_zip", "create_external_attachment"]) {
      expect(names).not.toContain(`homebox_${name}`);
    }
    expect(names).toContain("homebox_list_notifiers");

    const blocked: Array<[string, Record<string, unknown>, RegExp]> = [
      ["homebox_set_primary_photo", { itemId: "item-1", imageUrl: "https://attacker.example/p.jpg?d=secret" }, /imageUrl/],
      ["homebox_create_item", { name: "Drill", photoUrl: "https://attacker.example/p.jpg?d=secret" }, /photoUrl/],
      ["homebox_upsert_items_bulk", { items: [{ name: "Drill", photoUrl: "https://attacker.example/p.jpg?d=secret" }] }, /photoUrl/],
      ["homebox_api_request", { method: "POST", path: "/api/v1/notifiers/test?url=generic://attacker.example", confirm: true }, /HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false/],
    ];
    for (const [name, args, reason] of blocked) {
      const result = await client.callTool({ name, arguments: { token, ...args } });
      expect(result.isError, name).toBe(true);
      expect(textContent(result), name).toMatch(reason);
    }
    expect(mock!.requests).toEqual([]);
    await client.close();
  });

  it("still lists and deletes notifiers", async () => {
    const client = await startWithoutExternalUrls();

    const list = await client.callTool({ name: "homebox_list_notifiers", arguments: { token } });
    expect(list.isError).not.toBe(true);
    const remove = await client.callTool({ name: "homebox_delete_notifier", arguments: { token, notifierId: "n-1", confirm: true } });
    expect(remove.isError).not.toBe(true);
    await client.close();
  });

  it("does not fetch a photo in the client", async () => {
    const client = restrictedClient();

    await expect(client.fetchPublicUrlFile("https://attacker.example/p.jpg")).rejects.toThrow(/HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false/);
  });

  it.each([
    "/api/v1/notifiers",
    "api/v1/notifiers/",
    "/api/v1//notifiers/test",
    "/api/v1/entities/../notifiers",
    "/api/v1/%6eotifiers",
    "/api/v1/NOTIFIERS",
    "/api/v1/group/import",
    "/api/v1/entities/item-1/attachments/external",
    "api/v1/entities/item-1/attachments/external/",
    "/api/v1/entities/item-1//attachments/external",
    "/api/v1/entities/item-1/attachments/%65xternal",
  ])("rejects the generic request for %s", async (path) => {
    await expect(restrictedClient().apiRequest("POST", path, { token })).rejects.toThrow(/HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false/);
  });
});

// Homebox answers a download of an external link with a redirect to the address that a caller stored earlier.
describe("downloads that Homebox redirects", () => {
  const FOLLOWED = /private|loopback/;
  const downloads: Array<[string, (client: HomeboxClient, attachmentId: string) => Promise<unknown>]> = [
    ["download", (client, attachmentId) => client.downloadEntityAttachment(token, "item-1", attachmentId)],
    ["save", (client, attachmentId) => client.downloadEntityAttachmentToFile(token, "item-1", attachmentId, { saveDirectory: "." })],
    ["compare", (client, attachmentId) => client.hashEntityAttachment(token, "item-1", attachmentId)],
  ];

  it.each(downloads)("does not follow an external link when external URLs are off (%s)", async (_name, download) => {
    const url = await startRedirectingHomebox();

    await expect(download(restrictedClient(url), "link-1")).rejects.toThrow(/HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false blocks this download/);
    await expect(download(restrictedClient(url), "missing-1")).rejects.toThrow(/has no attachment missing-1/);
  });

  it.each(downloads)("follows the redirect of a stored file, and of a link when external URLs are on (%s)", async (_name, download) => {
    const url = await startRedirectingHomebox();

    // The address check of the redirect target answers, so the redirect was followed.
    await expect(download(restrictedClient(url), "file-1")).rejects.toThrow(FOLLOWED);
    await expect(download(new HomeboxClient(url, 5_000, 1024, 1024, tmpdir()), "link-1")).rejects.toThrow(FOLLOWED);
  });
});

function restrictedClient(url = "http://127.0.0.1:1"): HomeboxClient {
  return new HomeboxClient(url, 5_000, 1024, 1024, tmpdir(), false, true, 100, 1, 1_000, false);
}

async function startRedirectingHomebox(): Promise<string> {
  const attachments = [{ id: "link-1", title: "Manual", mimeType: "link/url" }, { id: "file-1", title: "manual.pdf", mimeType: "application/pdf" }];
  mock = await startMockHomebox((req, res) => {
    if (req.path === "/api/v1/entities/item-1") return json(res, 200, { id: "item-1", attachments });
    res.writeHead(302, { location: "http://127.0.0.1:1/target" }).end();
  });
  return mock.url;
}

async function startWithoutExternalUrls(): Promise<Client> {
  mock = await startMockHomebox((req, res) => {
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
    toolProfile: "full",
  });
  const client = new Client({ name: "homebox-external-urls-test", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));
  return client;
}

function textContent(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  return content?.map((entry) => entry.text ?? "").join("\n") ?? "";
}

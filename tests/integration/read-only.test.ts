import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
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

describe("read-only mode", () => {
  it("allows login and reads but blocks Homebox writes before they leave the process", async () => {
    const requests: MockHomeboxRequest[] = [];
    mock = await startMockHomebox((req, res) => {
      requests.push(req);
      if (req.method === "GET" && req.path === "/api/v1/groups/all") return json(res, 200, []);
      if (req.method === "POST" && req.path === "/api/v1/users/login") return json(res, 200, { token: "hb_read_only" });
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer({ ...testConfig(mock.url), readOnly: true });

    const client = new Client({ name: "homebox-read-only-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));

    const health = await fetch(new URL("/health", started.url));
    expect(await health.json()).toMatchObject({ readOnly: true });

    const login = await client.callTool({ name: "homebox_login", arguments: { username: "tester", password: "secret" } });
    expect(login.isError).not.toBe(true);

    const collections = await client.callTool({ name: "homebox_list_collections", arguments: { token: "Bearer hb_read_only" } });
    expect(collections.isError).not.toBe(true);

    const create = await client.callTool({
      name: "homebox_create_item",
      arguments: { token: "Bearer hb_read_only", body: { name: "Drill" } },
    });
    expect(create.isError).toBe(true);
    expect(textContent(create)).toMatch(/Read-only mode \(HOMEBOX_MCP_READ_ONLY\) blocks POST \/api\/v1\/entities/);

    expect(requests.some((req) => req.method === "POST" && req.path === "/api/v1/entities")).toBe(false);
    await client.close();
  });
});

function textContent(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  return content?.map((entry) => entry.text ?? "").join("\n") ?? "";
}

function testConfig(homeboxBaseUrl: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

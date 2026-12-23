import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig, type AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";

let started: StartedServer | undefined;

afterEach(async () => {
  await started?.close();
  started = undefined;
});

describe("tool profiles", () => {
  it("core keeps reads, auth and common writes but hides destructive extras", async () => {
    started = await startServer({ ...testConfig(), toolProfile: "core" });
    const client = await connect(started.url);
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toContain("homebox_list_items");
    expect(names).toContain("homebox_create_item");
    expect(names).toContain("homebox_login");
    expect(names).not.toContain("homebox_wipe_inventory");
    expect(names).not.toContain("homebox_delete_item");

    const health = await fetch(new URL("/health", started.url));
    expect(await health.json()).toMatchObject({ toolProfile: "core" });
    await client.close();
  });

  it("attachments exposes attachment and photo tools plus auth only", async () => {
    started = await startServer({ ...testConfig(), toolProfile: "attachments" });
    const client = await connect(started.url);
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toContain("homebox_upload_attachment");
    expect(names).toContain("homebox_download_attachment");
    expect(names).toContain("homebox_ensure_primary_photo");
    expect(names).toContain("homebox_login");
    expect(names).not.toContain("homebox_create_item");
    expect(names).not.toContain("homebox_list_items");
    await client.close();
  });

  it("rejects an unknown profile from the environment", () => {
    expect(() =>
      loadConfig({ HOMEBOX_BASE_URL: "http://127.0.0.1:9999", HOMEBOX_MCP_TOOL_PROFILE: "bogus" }),
    ).toThrow(/HOMEBOX_MCP_TOOL_PROFILE must be 'full', 'core' or 'attachments'/);
    expect(loadConfig({ HOMEBOX_BASE_URL: "http://127.0.0.1:9999", HOMEBOX_MCP_TOOL_PROFILE: "core" }).toolProfile).toBe("core");
  });
});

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

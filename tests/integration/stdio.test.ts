import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

let mock: MockHomeboxServer | undefined;
let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  await mock?.close();
  client = undefined;
  mock = undefined;
});

async function connectStdio(env: Record<string, string>): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/index.ts", "--stdio"],
    cwd: repoRoot,
    env: { ...getDefaultEnvironment(), ...env },
    stderr: "pipe",
  });
  const connected = new Client({ name: "stdio-test", version: "1.0.0" });
  await connected.connect(transport);
  client = connected;
  return connected;
}

describe("stdio MCP server", () => {
  it("skips HTTP-only listener validation and rejects OAuth", () => {
    const config = loadConfig({
      HOMEBOX_BASE_URL: "http://homebox.local",
      HOMEBOX_MCP_TRANSPORT: "stdio",
      HOMEBOX_MCP_HOST: "0.0.0.0",
    });
    expect(config.transport).toBe("stdio");
    expect(config.host).toBe("0.0.0.0");

    expect(() =>
      loadConfig({
        HOMEBOX_BASE_URL: "http://homebox.local",
        HOMEBOX_MCP_TRANSPORT: "stdio",
        HOMEBOX_MCP_OAUTH_ENABLED: "true",
      }),
    ).toThrow(/not supported with the stdio transport/);
  });

  it("uses HOMEBOX_TOKEN as the default session", async () => {
    mock = await startMockHomebox((request, response) => {
      if (request.method === "GET" && request.path === "/api/v1/groups/all") {
        json(response, 200, []);
        return;
      }
      if (request.method === "GET" && request.path === "/api/v1/users/self") {
        json(response, 200, { item: { id: "user-1" } });
        return;
      }
      json(response, 404, { error: "not found" });
    });

    const connected = await connectStdio({ HOMEBOX_BASE_URL: mock.url, HOMEBOX_TOKEN: "hb_stdio_token" });
    const tools = await connected.listTools();
    expect(tools.tools.some((tool) => tool.name === "homebox_list_collections")).toBe(true);

    const result = await connected.callTool({ name: "homebox_list_collections", arguments: {} });
    expect(result.isError).toBeFalsy();
    const request = mock.requests.find((entry) => entry.path === "/api/v1/groups/all");
    expect(request?.headers.authorization).toBe("Bearer hb_stdio_token");
  });

  it("requires login when HOMEBOX_TOKEN is absent", async () => {
    const connected = await connectStdio({ HOMEBOX_BASE_URL: "http://127.0.0.1:1" });
    const result = await connected.callTool({ name: "homebox_list_collections", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/Provide sessionKey\/token/);
  });
});

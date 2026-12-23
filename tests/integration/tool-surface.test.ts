import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig, ToolProfile } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";

const AUTH_TOOL_PATTERN = /^homebox_(login|logout|refresh_session|register_token)$/;
const ATTACHMENT_TOOL_PATTERN = /attachment|photo/;

type ListedTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;

afterEach(async () => {
  await started?.close();
  await mock?.close();
  started = undefined;
  mock = undefined;
});

describe("tool surface", () => {
  it("gives every registered tool a unique name and a complete contract", async () => {
    const tools = await listTools("full");
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);

    for (const tool of tools) {
      expect(tool.name, `${tool.name}: name prefix`).toMatch(/^homebox_/);
      expect(tool.description?.trim(), `${tool.name}: description`).toBeTruthy();
      expect(tool.inputSchema, `${tool.name}: input schema`).toMatchObject({ type: "object" });
      expect(tool.annotations, `${tool.name}: annotations`).toBeDefined();
    }
  });

  it("keeps every profile a subset of full and every read-only tool in core", async () => {
    const full = await listTools("full");
    const core = await listTools("core");
    const attachments = await listTools("attachments");
    const fullNames = names(full);
    const coreNames = names(core);
    const attachmentNames = names(attachments);

    for (const name of coreNames) expect(fullNames, `core member ${name}`).toContain(name);
    for (const name of attachmentNames) expect(fullNames, `attachments member ${name}`).toContain(name);

    for (const tool of full) {
      if (tool.annotations?.readOnlyHint === true) expect(coreNames, `read-only ${tool.name} in core`).toContain(tool.name);
      if (AUTH_TOOL_PATTERN.test(tool.name)) expect(coreNames, `auth ${tool.name} in core`).toContain(tool.name);
    }
    for (const tool of core) {
      expect(tool.annotations?.destructiveHint, `core member ${tool.name} must not be destructive`).not.toBe(true);
    }

    for (const tool of full) {
      if (ATTACHMENT_TOOL_PATTERN.test(tool.name)) expect(attachmentNames, `attachment ${tool.name} in attachments`).toContain(tool.name);
    }
    for (const tool of attachments) {
      const expected = ATTACHMENT_TOOL_PATTERN.test(tool.name) || AUTH_TOOL_PATTERN.test(tool.name);
      expect(expected, `unexpected attachments member ${tool.name}`).toBe(true);
    }
  });
});

async function listTools(profile: ToolProfile): Promise<ListedTool[]> {
  mock ??= await startMockHomebox((_req, res) => json(res, 500, { error: "Unexpected Homebox request" }));
  started = await startServer(testConfig(mock.url, profile));
  const client = new Client({ name: "homebox-tool-surface-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { Authorization: "Bearer mcp-secret" } },
  });
  await client.connect(transport);
  const result = await client.listTools();
  await client.close();
  await started.close();
  started = undefined;
  return result.tools as ListedTool[];
}

function names(tools: ListedTool[]): string[] {
  return tools.map((tool) => tool.name);
}

function testConfig(homeboxBaseUrl: string, toolProfile: ToolProfile): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    apiToken: "mcp-secret",
    toolProfile,
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

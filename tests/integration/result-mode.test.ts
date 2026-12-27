import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import type { AppConfig, ResultMode } from "../../src/config.js";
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

describe("tool result mode", () => {
  it.each<ResultMode>(["structured", "compatible"])("renders %s results", async (resultMode) => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/groups/all") return json(res, 200, [{ id: "g1", name: "Garage" }]);
      if (req.method === "GET" && req.path === "/api/v1/users/self") return json(res, 200, { item: { id: "user-1", defaultGroupId: "g1" } });
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer(testConfig(mock.url, resultMode));
    const client = new Client({ name: "homebox-result-mode-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));

    const result = await client.callTool({ name: "homebox_list_collections", arguments: { token: "Bearer test-token" } });
    const text = (result.content as Array<{ type: string; text?: string }>).map((entry) => entry.text ?? "").join("\n");

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toBeDefined();
    if (resultMode === "compatible") expect(text).toContain("Garage");
    else expect(text).toBe("Collections returned.");

    await client.close();
  });

  it("omits binary payloads from compatible text", async () => {
    const payload = Buffer.alloc(256 * 1024, 0x41);
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/entities/entity-1/attachments/att-1") {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(payload.byteLength) });
        res.end(payload);
        return;
      }
      json(res, 500, { error: `Unexpected Homebox request: ${req.method} ${req.path}` });
    });
    started = await startServer(testConfig(mock.url, "compatible"));
    const client = new Client({ name: "homebox-result-mode-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));

    const result = await client.callTool({
      name: "homebox_download_attachment",
      arguments: { token: "Bearer test-token", itemId: "entity-1", attachmentId: "att-1" },
    });
    const text = (result.content as Array<{ type: string; text?: string }>).map((entry) => entry.text ?? "").join("\n");
    const structured = result.structuredContent as Record<string, unknown>;

    expect(result.isError).not.toBe(true);
    expect(structured.base64).toBeTypeOf("string");
    expect(text).toContain('"base64Omitted":true');
    expect(text).not.toContain(String(structured.base64));

    await client.close();
  });
});

function testConfig(homeboxBaseUrl: string, resultMode: ResultMode): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    resultMode,
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

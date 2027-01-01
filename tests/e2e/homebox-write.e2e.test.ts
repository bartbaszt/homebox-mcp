import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { e2eWritesEnabled, testAccess, type TestAccess } from "../support/e2e-access.js";

type JsonRecord = Record<string, unknown>;

describe.skipIf(!e2eWritesEnabled)("real Homebox write E2E with cleanup", () => {
  let started: StartedServer;
  let client: Client;
  let access: TestAccess;
  let localRoot: string;
  let sessionKey: string;
  const createdItemIds: string[] = [];
  const stamp = `${Date.now()}-${process.pid}`;

  beforeAll(async () => {
    access = await testAccess();
    localRoot = await mkdtemp(join(tmpdir(), "homebox-write-e2e-"));
    started = await startServer(testConfig(access.url, localRoot));
    client = new Client({ name: "homebox-mcp-write-e2e", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: "Bearer e2e-mcp-token" } },
    });
    await client.connect(transport);
    const login = await call(client, "homebox_login", { username: access.login, password: access.password });
    sessionKey = (login as { sessionKey: string }).sessionKey;
    expect(sessionKey.length).toBeGreaterThan(10);
  });

  afterAll(async () => {
    const cleanupErrors: unknown[] = [];
    for (const itemId of createdItemIds) {
      try {
        await call(client, "homebox_delete_item", { sessionKey, itemId, confirm: true });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    await call(client, "homebox_logout", { sessionKey }).catch((error) => cleanupErrors.push(error));
    await client?.close();
    await started?.close();
    if (localRoot) await rm(localRoot, { recursive: true, force: true });
    if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, "E2E cleanup failed");
  });

  it("uploads a local file and saves the same bytes back", async () => {
    const itemId = await createOwnItem("attachment");
    const uploadName = `homebox-mcp-e2e-${stamp}.txt`;
    const uploadBody = `uploaded by homebox-mcp e2e ${stamp}`;
    await writeFile(join(localRoot, uploadName), uploadBody);

    await call(client, "homebox_upload_attachment", { sessionKey, itemId, filePath: uploadName, contentType: "text/plain" });

    const item = await call(client, "homebox_get_item", { sessionKey, itemId });
    const attachments = (item as { attachments: Array<{ id: string; title: string }> }).attachments;
    expect(attachments).toEqual([expect.objectContaining({ id: expect.any(String), title: uploadName })]);

    const savedName = `saved-${stamp}.txt`;
    const saved = await call(client, "homebox_download_attachment", { sessionKey, itemId, attachmentId: attachments[0].id, saveTo: savedName });
    expect(JSON.stringify(saved)).toContain(savedName);
    await expect(readFile(join(localRoot, savedName), "utf8")).resolves.toBe(uploadBody);
  });

  it("stores the purchase details of a new item", async () => {
    const itemId = await createOwnItem("purchase", {
      quantity: 2,
      notes: "created by homebox-mcp write E2E",
      purchaseTime: "2026-12-23",
      purchasePrice: 12.5,
      purchaseFrom: "e2e shop",
      serialNumber: `SN-${stamp}`,
    });

    await expect(call(client, "homebox_get_item", { sessionKey, itemId })).resolves.toMatchObject({
      quantity: 2,
      notes: "created by homebox-mcp write E2E",
      purchaseDate: expect.stringContaining("2026-12-23"),
      purchasePrice: 12.5,
      purchaseFrom: "e2e shop",
      serialNumber: `SN-${stamp}`,
    });
  });

  it("deletes an item only when the call confirms it", async () => {
    const itemId = await createOwnItem("delete");

    const unconfirmed = await client.callTool({ name: "homebox_delete_item", arguments: { sessionKey, itemId } });
    expect(unconfirmed.isError).toBe(true);
    await expect(call(client, "homebox_get_item", { sessionKey, itemId })).resolves.toMatchObject({ id: itemId });

    await call(client, "homebox_delete_item", { sessionKey, itemId, confirm: true });
    createdItemIds.splice(createdItemIds.indexOf(itemId), 1);
    const deleted = await client.callTool({ name: "homebox_get_item", arguments: { sessionKey, itemId } });
    expect(deleted.isError).toBe(true);
  });

  /** Creates an item that `afterAll` deletes again. */
  async function createOwnItem(purpose: string, details: JsonRecord = {}): Promise<string> {
    const created = (await call(client, "homebox_create_item", { sessionKey, name: `homebox-mcp-e2e-${purpose}-${stamp}`, ...details })) as {
      itemId: string;
      errors?: unknown[];
    };
    createdItemIds.push(created.itemId);
    expect(created.errors).toBeUndefined();
    return created.itemId;
  }
});

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (result.isError) throw new Error(`${name} failed: ${textContent(result)}`);
  return result.structuredContent;
}

function textContent(result: CallToolResult): string {
  return (result.content ?? []).map((entry) => (entry.type === "text" ? entry.text : entry.type)).join("\n");
}

function testConfig(homeboxBaseUrl: string, localFileRoot: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    apiToken: "e2e-mcp-token",
    localFileRoot,
    timeoutMs: 30_000,
    maxUploadBytes: 10 * 1024 * 1024,
    maxDownloadBytes: 10 * 1024 * 1024,
  };
}

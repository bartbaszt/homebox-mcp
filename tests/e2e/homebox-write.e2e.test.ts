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
    if (!isRecord(login)) throw new Error("homebox_login returned no structured content");
    sessionKey = String(login.sessionKey);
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

  it("uploads, saves, runs a workflow and deletes only its own items", async () => {
    const stamp = `${Date.now()}-${process.pid}`;
    const uploadName = `homebox-mcp-e2e-${stamp}.txt`;
    const uploadBody = `uploaded by homebox-mcp e2e ${stamp}`;
    await writeFile(join(localRoot, uploadName), uploadBody);

    const direct = await call(client, "homebox_create_item", { sessionKey, name: `homebox-mcp-e2e-direct-${stamp}`, quantity: 1 });
    const directId = requireId(direct);
    createdItemIds.push(directId);

    const uploaded = await call(client, "homebox_upload_attachment", {
      sessionKey,
      itemId: directId,
      filePath: uploadName,
      contentType: "text/plain",
    });
    expect(uploaded).toBeDefined();

    const item = await call(client, "homebox_get_item", { sessionKey, itemId: directId });
    const attachments = asRecords(isRecord(item) ? item.attachments : undefined);
    const attachmentId = attachments.map(recordId).find((id): id is string => Boolean(id));
    expect(attachmentId, "uploaded attachment id").toBeDefined();

    const savedName = `saved-${stamp}.txt`;
    const saved = await call(client, "homebox_download_attachment", {
      sessionKey,
      itemId: directId,
      attachmentId,
      saveTo: savedName,
    });
    expect(JSON.stringify(saved)).toContain(savedName);
    await expect(readFile(join(localRoot, savedName), "utf8")).resolves.toBe(uploadBody);

    const workflow = await call(client, "homebox_create_item", {
      sessionKey,
      name: `homebox-mcp-e2e-workflow-${stamp}`,
      quantity: 1,
      notes: "created by homebox-mcp write E2E",
      purchaseTime: "2026-12-23",
      purchasePrice: 12.5,
    });
    const workflowId = requireId(workflow);
    createdItemIds.push(workflowId);

    for (const itemId of [directId, workflowId]) {
      const fetched = await call(client, "homebox_get_item", { sessionKey, itemId });
      expect(JSON.stringify(fetched)).toContain(itemId);
    }

    await call(client, "homebox_delete_item", { sessionKey, itemId: directId, confirm: true });
    createdItemIds.splice(createdItemIds.indexOf(directId), 1);
    const deleted = await client.callTool({ name: "homebox_get_item", arguments: { sessionKey, itemId: directId } });
    expect(deleted.isError).toBe(true);
  });
});

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  if (result.isError) throw new Error(`${name} failed: ${textContent(result)}`);
  return result.structuredContent;
}

function textContent(result: CallToolResult): string {
  return (result.content ?? []).map((entry) => (entry.type === "text" ? entry.text : entry.type)).join("\n");
}

function asRecords(value: unknown): JsonRecord[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (!isRecord(value)) return [];
  for (const key of ["data", "items", "results"]) {
    const nested = value[key];
    if (Array.isArray(nested)) return nested.filter(isRecord);
  }
  return [value];
}

function recordId(record: JsonRecord): string | undefined {
  for (const key of ["id", "itemId", "attachmentId"]) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

function requireId(value: unknown): string {
  const id = asRecords(value).map(recordId).find((candidate): candidate is string => Boolean(candidate));
  if (!id) throw new Error(`Response did not include an id: ${JSON.stringify(value)}`);
  return id;
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

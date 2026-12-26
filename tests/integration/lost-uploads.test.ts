import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HomeboxClient } from "../../src/homebox-client.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { uploadPrimaryPhoto } from "../../src/workflows.js";
import { startFakeHomebox, type FakeHomebox } from "../support/fake-homebox.js";

const TEXT = Buffer.from("receipt").toString("base64");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("PNGDATA")]).toString("base64");

let homebox: FakeHomebox;
let server: StartedServer;
let mcp: Client;
let itemId: string;

beforeEach(async () => {
  homebox = await startFakeHomebox();
  server = await startServer({
    homeboxBaseUrl: homebox.url,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    timeoutMs: 5_000,
    maxUploadBytes: 1024,
    maxDownloadBytes: 1024,
  });
  mcp = new Client({ name: "lost-uploads-test", version: "0.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));
  await call("homebox_create_item", { body: { name: "Drill" } });
  itemId = homebox.items()[0]?.id as string;
});

afterEach(async () => {
  await mcp.close();
  await server.close();
  await homebox.close();
});

describe("uploads that Homebox accepts but does not store", () => {
  it.each([
    ["homebox_upload_entity_attachment", "entityId"],
    ["homebox_upload_attachment", "itemId"],
  ])("%s reports the lost file and accepts the repeated upload", async (tool, idField) => {
    const upload = { [idField]: itemId, fileName: "receipt.txt", base64: TEXT };
    homebox.loseNextUpload();

    const lost = await call(tool, upload);
    expect(lost.isError).toBe(true);
    expect(text(lost)).toContain('did not store "receipt.txt"');
    expect(titles()).toEqual([]);

    const repeated = await call(tool, upload);
    expect(repeated.isError).not.toBe(true);
    expect(titles()).toEqual(["receipt.txt"]);
  });

  it("accepts a stored file whose name Homebox changed", async () => {
    const result = await call("homebox_upload_entity_attachment", { entityId: itemId, fileName: "scan...txt", base64: TEXT });

    expect(result.isError).not.toBe(true);
    expect(titles()).toEqual(["scan.txt"]);
  });

  it("does not take a file that was stored before for the lost one", async () => {
    const upload = { entityId: itemId, fileName: "receipt.txt", base64: TEXT };
    await call("homebox_upload_entity_attachment", upload);
    homebox.loseNextUpload();

    expect((await call("homebox_upload_entity_attachment", upload)).isError).toBe(true);
    expect(titles()).toEqual(["receipt.txt"]);
  });

  it("does not take a file of a parallel upload for the lost one", async () => {
    homebox.loseNextUpload();

    const names = ["first.txt", "second.txt", "third.txt"];
    const results = await Promise.all(names.map((fileName) => call("homebox_upload_entity_attachment", { entityId: itemId, fileName, base64: TEXT })));

    const reportedAsStored = names.filter((_name, index) => !results[index]?.isError);
    expect(reportedAsStored).toHaveLength(2);
    expect(names.filter((name) => titles().includes(name))).toEqual(reportedAsStored);
  });

  it("keeps the previous primary photo when its replacement is lost", async () => {
    await call("homebox_ensure_primary_photo", { itemId, fileName: "old.png", base64: PNG });
    homebox.loseNextUpload();

    const result = await call("homebox_replace_primary_photo", { itemId, fileName: "new.png", base64: PNG, confirm: true });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('did not store "new.png"');
    expect(titles()).toEqual(["old.png"]);
    expect(homebox.requests.filter((request) => request.method === "DELETE")).toEqual([]);
  });
});

describe("photo uploads next to a parallel upload", () => {
  const OTHER_PNG = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from("OTHER")]);
  const stored = () => homebox.items()[0]?.attachments ?? [];
  const uploadedId = (result: CallToolResult) => (result.structuredContent as { attachment?: { id?: string } }).attachment?.id;

  describe.each(["homebox_upload_primary_photo_from_file", "homebox_replace_primary_photo", "homebox_ensure_primary_photo"])("%s", (tool) => {
    it.each([
      ["with the same name", "photo.png", "photo.png"],
      ["with another name when Homebox changes the name of this file", "photo...png", "other.png"],
    ])("returns its own photo, not the one %s", async (_case, fileName, otherName) => {
      homebox.addPhotoBeforeNextUpload(otherName, OTHER_PNG);

      const result = await call(tool, { itemId, fileName, base64: PNG, confirm: true });

      expect(stored()).toHaveLength(2);
      expect(uploadedId(result)).toBe(stored()[1]?.id);
    });

    it("reports an error and deletes nothing when only the other photo with the same name was stored", async () => {
      await call("homebox_ensure_primary_photo", { itemId, fileName: "old.png", base64: PNG });
      homebox.addPhotoBeforeNextUpload("photo.png", OTHER_PNG);
      homebox.loseNextUpload();

      const result = await call(tool, { itemId, fileName: "photo.png", base64: PNG, confirm: true });

      expect(result.isError).toBe(true);
      expect(text(result)).toContain(`none of the new attachments (${stored()[1]?.id}) could be confirmed as "photo.png"`);
      expect(titles()).toEqual(["old.png", "photo.png"]);
    });
  });

  it("confirms a photo that is larger than the download limit", async () => {
    const client = new HomeboxClient(homebox.url, 5_000, 1024, 4);

    await expect(uploadPrimaryPhoto(client, "token", { itemId, fileName: "photo.png", base64: PNG })).resolves.toMatchObject({ attachment: { title: "photo.png" } });
  });

  it("keeps the previous primary photo when the content of the new one cannot be read", async () => {
    await call("homebox_ensure_primary_photo", { itemId, fileName: "old.png", base64: PNG });
    homebox.failNext("GET", /\/attachments\/[^/]+$/);

    const result = await call("homebox_replace_primary_photo", { itemId, fileName: "new.png", base64: PNG, confirm: true });

    expect(result.isError).toBe(true);
    expect(titles()).toEqual(["old.png", "new.png"]);
  });
});

async function call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await mcp.callTool({ name, arguments: { token: "Bearer token", ...args } })) as CallToolResult;
}

function text(result: CallToolResult): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function titles(): unknown[] {
  const attachments = homebox.items()[0]?.attachments as Array<{ title?: unknown }>;
  return attachments.map(({ title }) => title);
}

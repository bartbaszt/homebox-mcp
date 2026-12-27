import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { createMcpServer, createRuntime } from "../../src/server.js";
import { selectTools, type ToolName } from "../../src/tool-catalog.js";

type JsonSchema = { type?: string; description?: string; properties?: Record<string, JsonSchema>; [key: string]: unknown };

interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

interface Surface {
  tools: ListedTool[];
  instructions: string;
}

const TOOL_NAME = /\bhomebox_([a-z_]+)/g;
const repository = new URL("../../", import.meta.url);

const switches: Array<[string, Partial<AppConfig>, boolean]> = [
  ["no switch", {}, false],
  ["read-only", { readOnly: true }, false],
  ["no destructive tools", { allowDestructive: false }, false],
  ["no external URLs", { allowExternalUrls: false }, false],
  ["every switch", { readOnly: true, allowDestructive: false, allowExternalUrls: false }, false],
  ["an OAuth connection", {}, true],
];
const profiles = ["standard", "extended", "full", "attachments"] as const;
const variants = profiles.flatMap((toolProfile) => switches.map(([label, config, oauth]) => ({ label: `${toolProfile} with ${label}`, config: { ...config, toolProfile }, oauth })));

describe("tool surface", () => {
  it("gives every tool of the catalog a complete contract", async () => {
    const { tools } = await surface({ toolProfile: "full" });
    expect(tools.map((tool) => tool.name).sort()).toEqual([...selectTools({ profile: "full" })].map((name) => `homebox_${name}`).sort());

    for (const tool of tools) {
      expect(tool.title?.trim(), `${tool.name}: title`).toBeTruthy();
      expect(tool.description?.trim(), `${tool.name}: description`).toBeTruthy();
      expect(tool.inputSchema, `${tool.name}: input schema`).toMatchObject({ type: "object" });
      // The MCP default of destructiveHint is true, so a tool that writes must state it.
      expect(typeof tool.annotations?.readOnlyHint, `${tool.name}: readOnlyHint`).toBe("boolean");
      if (!tool.annotations?.readOnlyHint) expect(typeof tool.annotations?.destructiveHint, `${tool.name}: destructiveHint`).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint, `${tool.name}: openWorldHint`).toBe("boolean");
      for (const [name, parameter] of Object.entries(tool.inputSchema.properties ?? {})) {
        expect(describes(parameter), `${tool.name}.${name}: description`).toBe(true);
      }
    }
  });

  it("offers only read tools in read-only mode, apart from session and token handling", async () => {
    const { tools } = await surface({ toolProfile: "full", readOnly: true });
    const writes = tools.filter((tool) => !tool.annotations?.readOnlyHint).map((tool) => tool.name).sort();
    expect(writes).toEqual(["homebox_login", "homebox_logout", "homebox_refresh_session", "homebox_register_token", "homebox_revoke_all_tokens", "homebox_revoke_token"]);
  });

  it.each(variants)("names only tools that are offered: $label", async ({ config, oauth }) => {
    const { tools, instructions } = await surface(config, oauth);
    const offered = new Set(tools.map((tool) => tool.name));
    expect(offered.size).toBeGreaterThan(0);

    const unknown = [JSON.stringify(instructions), ...tools.map((tool) => JSON.stringify(tool))]
      .flatMap((text) => [...text.matchAll(TOOL_NAME)].map((match) => match[0]))
      .filter((name) => !offered.has(name));
    expect([...new Set(unknown)]).toEqual([]);
    for (const tool of tools) expect(tool.description?.trim(), `${tool.name}: description`).toBeTruthy();
  });

  it("uses only names from the catalog in the sources", async () => {
    // A misspelled name would silently remove its sentence from every description.
    const known = selectTools({ profile: "full" });
    const directory = new URL("src/", repository);
    const unknown: string[] = [];
    for (const file of (await readdir(directory)).filter((name) => name.endsWith(".ts"))) {
      const source = await readFile(new URL(file, directory), "utf8");
      for (const match of source.matchAll(/\bhomebox_([a-z]+(?:_[a-z]+)*)/g)) {
        if (!known.has(match[1] as ToolName)) unknown.push(`${file}: ${match[0]}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it.each(["homebox-client.ts", "workflows.ts", "session-store.ts", "index.ts"])("names no tool in %s, which does not know what is offered", async (file) => {
    const source = await readFile(new URL(`src/${file}`, repository), "utf8");
    expect(source.match(/\bhomebox_[a-z_]+/g) ?? []).toEqual([]);
  });

  it("matches the tables in docs/API-COVERAGE.md", async () => {
    const full = selectTools({ profile: "full" });
    const readOnly = selectTools({ profile: "full", readOnly: true });
    const keepsData = selectTools({ profile: "full", allowDestructive: false });
    const noExternalUrls = selectTools({ profile: "full", allowExternalUrls: false });
    const level = (name: ToolName) => (["standard", "extended", "full"] as const).find((profile) => selectTools({ profile }).has(name));
    const marks = (name: ToolName) => [readOnly.has(name) && "R", !keepsData.has(name) && "D", !noExternalUrls.has(name) && "U"].filter(Boolean).join("");

    const documented: string[] = [];
    let group = "";
    for (const line of (await readFile(new URL("docs/API-COVERAGE.md", repository), "utf8")).split(/\r?\n/)) {
      group = /^### Group `([a-z-]+)`$/.exec(line)?.[1] ?? group;
      const row = /^\| `homebox_([a-z_]+)` \| `([a-z]+)` \|([^|]*)\|/.exec(line);
      if (!row) continue;
      const name = row[1] as ToolName;
      documented.push(name);
      expect({ name, group, level: row[2], marks: row[3]?.replace(/[^A-Z]/g, "") }).toEqual({
        name,
        group: selectTools({ profile: "none", include: [`group:${group}`] }).has(name) ? group : "another group",
        level: level(name),
        marks: marks(name),
      });
    }
    expect(documented.sort()).toEqual([...full].sort());
  });

  it("names only existing tools in the user documentation", async () => {
    // CHANGELOG.md is left out, because it also names the tools of earlier versions.
    const known = selectTools({ profile: "full" });
    const guides = (await readdir(new URL("docs/", repository))).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`);
    const unknown: string[] = [];
    for (const file of ["README.md", "SECURITY.md", "llms.txt", ".env.example", ...guides]) {
      const text = await readFile(new URL(file, repository), "utf8");
      for (const match of text.matchAll(/\bhomebox_([a-z]+(?:_[a-z]+)*)/g)) {
        if (!known.has(match[1] as ToolName)) unknown.push(`${file}: ${match[0]}`);
      }
    }
    expect(unknown).toEqual([]);
  });
});

/** Lists the tools and instructions without HTTP, because the variants multiply. */
async function surface(config: Partial<AppConfig>, oauth = false): Promise<Surface> {
  const state = createRuntime({ ...baseConfig, ...config });
  const connection = oauth ? { current: state.sessions.get(state.sessions.set({ token: "hb_oauth" }).sessionKey) } : undefined;
  const server = createMcpServer(state, connection);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "homebox-tool-surface-test", version: "0.1.0" });
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  const instructions = client.getInstructions() ?? "";
  await client.close();
  return { tools: tools as ListedTool[], instructions };
}

function describes(schema: JsonSchema): boolean {
  return Boolean(schema.description?.trim());
}

const baseConfig: AppConfig = {
  homeboxBaseUrl: "http://127.0.0.1:9999",
  host: "127.0.0.1",
  port: 0,
  mcpPath: "/mcp",
  timeoutMs: 5_000,
  maxUploadBytes: 1024 * 1024,
  maxDownloadBytes: 1024 * 1024,
};

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { AppConfig } from "../../src/config.js";
import { createMcpServer, createRuntime } from "../../src/server.js";

export type JsonSchema = { type?: string; description?: string; properties?: Record<string, JsonSchema>; [key: string]: unknown };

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

const switches: Array<[string, Partial<AppConfig>, boolean]> = [
  ["no switch", {}, false],
  ["read-only", { readOnly: true }, false],
  ["no destructive tools", { allowDestructive: false }, false],
  ["no external URLs", { allowExternalUrls: false }, false],
  ["every switch", { readOnly: true, allowDestructive: false, allowExternalUrls: false }, false],
  ["an OAuth connection", {}, true],
];
const profiles = ["standard", "extended", "full", "attachments"] as const;

/** Every profile with every switch, for checks that must hold for each list a client can see. */
export const surfaceVariants = profiles.flatMap((toolProfile) => switches.map(([label, config, oauth]) => ({ label: `${toolProfile} with ${label}`, config: { ...config, toolProfile }, oauth })));

/** Lists the tools and instructions without HTTP, because the variants multiply. */
export async function surface(config: Partial<AppConfig>, oauth = false): Promise<Surface> {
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

const baseConfig: AppConfig = {
  homeboxBaseUrl: "http://127.0.0.1:9999",
  host: "127.0.0.1",
  port: 0,
  mcpPath: "/mcp",
  timeoutMs: 5_000,
  maxUploadBytes: 1024 * 1024,
  maxDownloadBytes: 1024 * 1024,
};

// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { type AppConfig, loadConfig, validateConfigSecurity } from "./config.js";
import { createMcpServer, createRuntime, type RuntimeState } from "./server.js";

export interface StartedStdioServer {
  state: RuntimeState;
  server: McpServer;
  transport: StdioServerTransport;
  close: () => Promise<void>;
}

/**
 * Runs the MCP server over stdin/stdout for local harnesses.
 *
 * stdout carries the MCP protocol, so every diagnostic must go to stderr.
 */
export async function startStdioServer(config: AppConfig = loadConfig(process.env, { transport: "stdio" })): Promise<StartedStdioServer> {
  validateConfigSecurity(config);
  const state = createRuntime(config);
  await state.homebox.cleanupStaleTemporaryFiles();
  const server = createMcpServer(state);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= server.close().finally(async () => {
      await state.homebox.close();
    }).then(() => undefined);
    return closePromise;
  };

  return { state, server, transport, close };
}

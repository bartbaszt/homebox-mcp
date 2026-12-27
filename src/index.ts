#!/usr/bin/env node
// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { type TransportKind, loadConfig } from "./config.js";
import { startServer } from "./server.js";
import { startStdioServer } from "./stdio.js";

interface CliOptions {
  transport?: TransportKind;
  help?: boolean;
}

const USAGE = `Usage: homebox-mcp [options]

Options:
  --stdio                 Serve MCP over stdin/stdout for local harnesses.
  --http                  Serve MCP over Streamable HTTP (default).
  --transport <kind>      Transport kind: stdio or http.
  -h, --help              Show this help.

Environment:
  HOMEBOX_BASE_URL        Homebox instance URL (required).
  HOMEBOX_TOKEN           Optional Homebox token for the default stdio session.
  HOMEBOX_MCP_TRANSPORT   Transport kind when no CLI option is given: stdio or http.
`;

function parseCli(argv: string[]): CliOptions {
  const options: CliOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--stdio") {
      options.transport = "stdio";
    } else if (arg === "--http") {
      options.transport = "http";
    } else if (arg === "--transport" || arg.startsWith("--transport=")) {
      const value = arg === "--transport" ? argv[++index] : arg.slice("--transport=".length);
      options.transport = parseTransport(value);
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument '${arg}'. Use --help for usage.`);
    }
  }
  return options;
}

function parseTransport(value: string | undefined): TransportKind {
  if (value === "stdio") return "stdio";
  if (value === "http" || value === "streamable-http") return "http";
  throw new Error("--transport must be 'stdio' or 'http'");
}

function installShutdown(close: () => Promise<void>): void {
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shutdownPromise) return;
    console.error(`Received ${signal}; shutting down Homebox MCP`);
    shutdownPromise = close().catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const config = loadConfig(process.env, { transport: options.transport });
  if (config.transport === "stdio") {
    const started = await startStdioServer(config);
    console.error(`Homebox MCP running over stdio (Homebox: ${config.homeboxBaseUrl})`);
    if (started.state.defaultSessionKey) console.error("Default Homebox session configured from HOMEBOX_TOKEN.");
    else console.error("No HOMEBOX_TOKEN set; the agent has to sign in to Homebox and pass sessionKey to the tools.");
    installShutdown(started.close);
    return;
  }

  const started = await startServer(config);
  const protocol = started.state.config.tlsKeyPath ? "HTTPS" : "HTTP";
  console.error(`Homebox MCP listening over ${protocol} at ${started.url}`);
  if (!started.state.config.apiToken && !started.state.config.oauth?.enabled) {
    console.error("WARNING: HOMEBOX_MCP_API_TOKEN is not set. Do not expose this server externally without it.");
  }
  if (started.state.config.oauth?.enabled && !started.state.config.oauth.publicUrl) {
    console.error("WARNING: HOMEBOX_MCP_PUBLIC_URL is not set. The OAuth resource identifier is derived from the request Host, which only works for local development.");
  }
  installShutdown(started.close);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

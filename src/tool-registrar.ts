// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { ResultMode } from "./config.js";
import { HomeboxMcpError, toSafeError } from "./errors.js";
import type { HomeboxClient } from "./homebox-client.js";
import { logEvent, sessionLabel } from "./log.js";
import { currentResultMode, requestSignal, runWithCollection, runWithRequestSignal, runWithResultMode } from "./request-context.js";
import type { ConnectionSessionRef, SessionStore } from "./session-store.js";
import { type ToolName, type ToolSelectionOptions, isDestructiveTool, offeredText, selectTools } from "./tool-catalog.js";

export interface ToolState {
  homebox: HomeboxClient;
  sessions: SessionStore;
  connectionSession?: ConnectionSessionRef;
  /** Default stdio session registered from HOMEBOX_TOKEN. */
  defaultSessionKey?: string;
  /** Result rendering mode. Defaults to structured. */
  resultMode?: ResultMode;
  /** Profile, exceptions and safety switches that decide which tools are advertised. */
  selection?: ToolSelectionOptions;
  /** Downloads may be saved beneath HOMEBOX_MCP_LOCAL_FILE_ROOT. Defaults to true. */
  allowLocalWrites?: boolean;
}

/** A sentence of a description. One that names a tool missing on this server is left out. */
type Sentence = string | false;

interface ToolHints {
  readOnlyHint: boolean;
  idempotentHint: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

/** Changes nothing. */
export const READS: ToolHints = { readOnlyHint: true, idempotentHint: true };
/** Every call adds or triggers something. */
export const ADDS: ToolHints = { readOnlyHint: false, idempotentHint: false };
/** The same call again leaves the same state. */
export const EDITS: ToolHints = { readOnlyHint: false, idempotentHint: true };

interface AuthArgs {
  sessionKey?: string;
  token?: string;
}

interface ToolDefinition<Input extends z.ZodRawShape, Data> {
  title: string;
  description: Sentence[];
  input?: Input;
  output?: z.ZodRawShape;
  hints: ToolHints;
  /** Calls that need confirm=true. Tools that remove data always need it. */
  confirm?: (args: z.output<z.ZodObject<Input>>) => boolean;
  run: (args: z.output<z.ZodObject<Input>>) => Data | Promise<Data>;
  done: string | ((data: Data) => string);
}

type RawHandler = (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult>;

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const arrayDataOutput = { data: z.array(z.unknown()) };
export const downloadedFileOutput = {
  contentType: z.string().optional(),
  contentLength: z.number().int().nonnegative(),
  base64: z.string().optional().describe("Base64 content when the file was not saved to disk."),
  text: z.string().optional(),
  savedPath: z.string().optional().describe("Absolute path when the file was saved to disk."),
  relativePath: z.string().optional().describe("Path relative to HOMEBOX_MCP_LOCAL_FILE_ROOT when saved."),
  fileName: z.string().optional(),
};

/** Registers the tools that the active selection contains, with shared input, confirmation, logging and results. */
export class ToolRegistrar {
  readonly homebox: HomeboxClient;
  readonly sessions: SessionStore;
  /** Homebox rejects every write, so options that write are not offered. */
  readonly readOnly: boolean;
  readonly allowExternalUrls: boolean;
  readonly allowDestructive: boolean;
  readonly allowLocalWrites: boolean;
  /** Input of tools for the user account. */
  readonly auth: ReturnType<ToolRegistrar["authInput"]>;
  /** Input of tools whose data belongs to one collection. The collection ID becomes the X-Tenant header. */
  readonly collection: ReturnType<ToolRegistrar["collectionInput"]>;
  private readonly selected: ReadonlySet<ToolName>;

  constructor(private readonly server: McpServer, private readonly state: ToolState) {
    const selection = state.selection ?? {};
    this.homebox = state.homebox;
    this.sessions = state.sessions;
    this.readOnly = selection.readOnly ?? false;
    this.allowExternalUrls = selection.allowExternalUrls ?? true;
    this.allowDestructive = selection.allowDestructive ?? true;
    this.allowLocalWrites = state.allowLocalWrites ?? true;
    this.selected = selectTools({ ...selection, oauthConnection: Boolean(state.connectionSession) });
    this.auth = this.authInput();
    this.collection = this.collectionInput();
  }

  has(name: ToolName): boolean {
    return this.selected.has(name);
  }

  /** Joins sentences without those that name a tool that this server does not offer. */
  text(...sentences: Sentence[]): string {
    return offeredText(sentences, this.selected);
  }

  /** Optional parameters that exist only in some configurations. A handler sees the missing ones as undefined. */
  when<Shape extends z.ZodRawShape>(enabled: boolean, shape: Shape): Shape {
    return enabled ? shape : ({} as Shape);
  }

  token(args: AuthArgs): string {
    const token = this.optionalToken(args);
    if (!token) throw new HomeboxMcpError("auth", "Provide sessionKey/token or connect to this MCP server with OAuth.");
    return token;
  }

  optionalToken(args: AuthArgs): string | undefined {
    if (this.state.connectionSession && (args.token || args.sessionKey)) {
      throw new HomeboxMcpError("auth", "Do not pass token or sessionKey when using MCP OAuth; the OAuth connection session is used automatically.");
    }
    if (args.token) return args.token;
    if (args.sessionKey) return this.sessions.get(args.sessionKey).token;
    return defaultSessionToken(this.state);
  }

  ensureSessionToolsAllowed(): void {
    if (this.state.connectionSession) throw new HomeboxMcpError("auth", "Session management tools are disabled for MCP OAuth connections; use the OAuth-authorized Homebox session for tool calls.");
  }

  add<Input extends z.ZodRawShape, Data>(name: ToolName, tool: ToolDefinition<Input, Data>): void {
    if (!this.has(name)) return;
    const fullName = `homebox_${name}`;
    const destructive = isDestructiveTool(name);
    const confirm = destructive ? () => true : tool.confirm;
    const register = this.server.registerTool.bind(this.server) as unknown as (name: string, config: object, handler: RawHandler) => void;
    register(
      fullName,
      {
        title: tool.title,
        description: this.text(...tool.description),
        // Strict, so that a parameter that does not exist gives an error instead of being ignored.
        inputSchema: z.strictObject({
          ...tool.input,
          ...(confirm ? { confirm: z.boolean().optional().describe(destructive ? "Must be true. Set it only when the user wants this, because it removes or replaces data." : "Must be true for POST, PUT, PATCH and DELETE.") } : {}),
        }),
        ...(tool.output ? { outputSchema: tool.output } : {}),
        annotations: {
          openWorldHint: true,
          ...(tool.hints.readOnlyHint ? {} : { destructiveHint: destructive }),
          ...tool.hints,
        },
      },
      (args, extra) => {
        const { collectionId, confirm: confirmed, ...input } = args;
        const typed = input as z.output<z.ZodObject<Input>>;
        const call = () => toolResult(() => tool.run(typed), tool.done, tool.output !== undefined);
        return this.inRequest(collectionId as string | undefined, extra, () =>
          confirm?.(typed) ? this.runConfirmed(fullName, confirmed === true, input, call) : call());
      },
    );
  }

  private inRequest<T>(collectionId: string | undefined, extra: unknown, action: () => T): T {
    const connectionSignal = requestSignal();
    const handlerSignal = (extra as { signal?: AbortSignal } | undefined)?.signal;
    const signal = connectionSignal && handlerSignal ? AbortSignal.any([connectionSignal, handlerSignal]) : handlerSignal ?? connectionSignal;
    return runWithResultMode(this.state.resultMode ?? "structured", () => runWithRequestSignal(signal, () => runWithCollection(collectionId, action)));
  }

  private async runConfirmed(name: string, confirmed: boolean, args: Record<string, unknown>, call: () => Promise<CallToolResult>): Promise<CallToolResult> {
    const method = typeof args.method === "string" ? args.method.toUpperCase() : undefined;
    if (!confirmed) {
      const reason = method ? ` for ${method} requests` : ", because it removes or replaces data";
      return { isError: true, content: [{ type: "text", text: `${name} requires confirm=true${reason}.` }] };
    }
    let ok = false;
    try {
      const result = await call();
      ok = result.isError !== true;
      return result;
    } finally {
      logEvent("info", "destructive_tool", {
        tool: name,
        method,
        ok,
        session: sessionLabel(this.state.connectionSession?.current.sessionKey ?? (args.sessionKey as string | undefined) ?? this.state.defaultSessionKey),
      });
    }
  }

  /** An OAuth connection has its own session, so credentials are neither offered nor accepted there. */
  private authInput() {
    return this.when(!this.state.connectionSession, {
      sessionKey: z.string().min(1).optional().describe(this.text("Homebox session key.", "homebox_login returns it.")),
      token: z.string().min(1).optional().describe("Raw Homebox token or API key instead of sessionKey. Prefer sessionKey, so that tokens stay out of prompts."),
    });
  }

  private collectionInput() {
    const source = "Get it from homebox_list_collections.";
    return {
      ...this.authInput(),
      collectionId: z.string().refine((value) => UUID_PATTERN.test(value), this.text("collectionId must be a collection UUID.", source)).optional()
        .describe(this.text("Collection ID. Omit for the user's default collection.", source)),
    };
  }
}

/** An edit without a single change is a mistake of the caller, for example a misunderstood parameter. */
export function someChange<Changes extends object>(changes: Changes): Changes {
  if (Object.values(changes).every((value) => value === undefined)) throw new HomeboxMcpError("validation", "Provide at least one field to change.");
  return changes;
}

export function defaultSessionToken(state: ToolState): string | undefined {
  if (state.connectionSession) return state.connectionSession.current.token;
  if (!state.defaultSessionKey) return undefined;
  return state.sessions.get(state.defaultSessionKey).token;
}

async function toolResult<T>(action: () => T | Promise<T>, message: string | ((data: T) => string), hasOutputSchema: boolean): Promise<CallToolResult> {
  try {
    const data = await action();
    const done = typeof message === "function" ? message(data) : message;
    const content = downloadImageContent(data, done) ?? savedDownloadContent(data);
    const fallback = content
      ? undefined
      : currentResultMode() === "compatible" && data !== undefined
        ? [{ type: "text" as const, text: compatibleText(data) }]
        : [{ type: "text" as const, text: `${done}.` }];
    return {
      content: content ?? fallback as CallToolResult["content"],
      structuredContent: toStructuredContent(data),
    };
  } catch (error) {
    const safe = toSafeError(error);
    return {
      isError: true,
      content: [{ type: "text", text: `${safe.kind}: ${safe.message}` }],
      // Clients check structured content against the output schema even for errors, and then show the mismatch instead of the error.
      ...(hasOutputSchema ? {} : { structuredContent: safe }),
    };
  }
}

function compatibleText(data: unknown): string {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    if (typeof record.base64 === "string") {
      const { base64, text, ...rest } = record;
      return JSON.stringify({
        ...rest,
        base64Omitted: true,
        base64Length: base64.length,
        ...(typeof text === "string" ? { textOmitted: true, textLength: text.length } : {}),
      });
    }
  }
  return JSON.stringify(data);
}

function savedDownloadContent(data: unknown): CallToolResult["content"] | undefined {
  if (!data || typeof data !== "object") return undefined;
  const saved = data as { savedPath?: unknown; contentLength?: unknown };
  if (typeof saved.savedPath !== "string") return undefined;
  const size = typeof saved.contentLength === "number" ? ` (${saved.contentLength} bytes)` : "";
  return [{ type: "text", text: `Saved to ${saved.savedPath}${size}.` }];
}

function downloadImageContent(data: unknown, done: string): CallToolResult["content"] | undefined {
  if (!data || typeof data !== "object") return undefined;
  const file = data as { base64?: unknown; contentType?: string; contentLength?: number };
  if (typeof file.base64 !== "string" || !file.contentType?.startsWith("image/")) return undefined;
  return [
    { type: "image", data: file.base64, mimeType: file.contentType },
    { type: "text", text: `${done} (${file.contentType}, ${file.contentLength} bytes).` },
  ];
}

function toStructuredContent(data: unknown): Record<string, unknown> {
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  if (data === undefined) return { ok: true };
  return { data };
}

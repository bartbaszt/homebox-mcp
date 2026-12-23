// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { createHash } from "node:crypto";

export type LogFields = Record<string, string | number | boolean | undefined>;

const WINDOW_MS = 60_000;
const MAX_LINES_PER_WINDOW = 20;
const MAX_VALUE_LENGTH = 4_000;
/** Bearer headers, the OAuth secrets issued by this server and Homebox API keys. */
const SECRET_PATTERN = /\bBearer\s+[^\s"',]+|\b(?:access|refresh|code)_[A-Za-z0-9_-]{40,}|\bhb_[A-Za-z0-9_-]+/gi;

const windows = new Map<string, { resetAt: number; lines: number; suppressed: number }>();

/**
 * Writes one JSON line per event to stderr, because stdout carries the MCP protocol in stdio mode.
 *
 * Callers must not pass passwords, tokens, session keys, usernames or request bodies. Every event
 * is limited per minute, so a flood of requests cannot fill the log; the next line of that event
 * reports how many were left out.
 */
export function logEvent(level: "info" | "warn" | "error", event: string, fields: LogFields = {}): void {
  const now = Date.now();
  const previous = windows.get(event);
  const window = previous && previous.resetAt > now ? previous : { resetAt: now + WINDOW_MS, lines: 0, suppressed: 0 };
  if (window !== previous) windows.set(event, window);
  if (window.lines >= MAX_LINES_PER_WINDOW) {
    window.suppressed += 1;
    return;
  }
  window.lines += 1;
  const safeFields = Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, typeof value === "string" ? redact(value) : value]));
  const suppressed = window !== previous && previous?.suppressed ? previous.suppressed : undefined;
  console.error(JSON.stringify({ time: new Date(now).toISOString(), level, event, ...safeFields, suppressed }));
}

/** Logs an error that the client only sees as a generic message. */
export function logError(event: string, error: unknown, fields: LogFields = {}): void {
  logEvent("error", event, { ...fields, error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
}

/** Short label that connects the log lines of one session without revealing its secret key. */
export function sessionLabel(sessionKey: string | undefined): string | undefined {
  return sessionKey ? createHash("sha256").update(sessionKey).digest("hex").slice(0, 12) : undefined;
}

function redact(value: string): string {
  return value.replace(SECRET_PATTERN, "[redacted]").slice(0, MAX_VALUE_LENGTH);
}

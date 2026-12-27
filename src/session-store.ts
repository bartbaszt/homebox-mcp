// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { randomUUID } from "node:crypto";

import { HomeboxMcpError } from "./errors.js";
import { logEvent, sessionLabel } from "./log.js";

export interface HomeboxSession {
  sessionKey: string;
  token: string;
  username?: string;
  expiresAt?: string;
  attachmentToken?: string;
  createdAt: string;
  refreshedAt?: string;
  /** Homebox user ID. Decides whose session makes room when the store is full. */
  ownerId?: string;
  /** Set for the session from the server configuration, which is never evicted. */
  pinned?: boolean;
}

/**
 * Mutable holder for the Homebox session of an MCP connection.
 *
 * Long-lived transports (SSE) must not capture the session by value: the OAuth grant can rotate
 * its Homebox token while the stream stays open, and tool calls have to follow the current token.
 */
export interface ConnectionSessionRef {
  current: HomeboxSession;
}

export interface PublicSessionInfo {
  sessionKey: string;
  username?: string;
  expiresAt?: string;
  hasAttachmentToken: boolean;
  createdAt: string;
  refreshedAt?: string;
}

export class SessionStore {
  /** Ordered from the least to the most recently used session. */
  private readonly sessions = new Map<string, HomeboxSession>();

  constructor(private readonly maxSessions = 1_000) {
    if (!Number.isInteger(maxSessions) || maxSessions <= 0) {
      throw new HomeboxMcpError("config", "Session capacity must be a positive integer");
    }
  }

  set(session: Omit<HomeboxSession, "sessionKey" | "createdAt"> & { sessionKey?: string; createdAt?: string }): PublicSessionInfo {
    this.evictExpired();
    const sessionKey = session.sessionKey?.trim() || randomUUID();
    if (!this.sessions.has(sessionKey) && this.sessions.size >= this.maxSessions && !this.evictForOwner(session.ownerId)) {
      throw new HomeboxMcpError("auth", `Session capacity (${this.maxSessions}) reached.`);
    }
    const createdAt = session.createdAt ?? new Date().toISOString();
    const stored: HomeboxSession = { ...session, sessionKey, createdAt };
    this.touch(stored);
    return this.toPublic(stored);
  }

  get(sessionKey: string): HomeboxSession {
    const session = this.sessions.get(sessionKey);
    if (!session) throw new HomeboxMcpError("auth", "Unknown sessionKey. Sign in to Homebox again and use the new sessionKey.");
    if (isExpired(session, Date.now())) {
      this.sessions.delete(sessionKey);
      throw new HomeboxMcpError("auth", "Session expired. Sign in to Homebox again and use the new sessionKey.");
    }
    this.touch(session);
    return session;
  }

  updateToken(sessionKey: string, token: string, expiresAt?: string, attachmentToken?: string): PublicSessionInfo {
    const session = this.get(sessionKey);
    session.token = token;
    session.expiresAt = expiresAt;
    session.attachmentToken = attachmentToken ?? session.attachmentToken;
    session.refreshedAt = new Date().toISOString();
    return this.toPublic(session);
  }

  delete(sessionKey: string): boolean {
    return this.sessions.delete(sessionKey);
  }

  list(): PublicSessionInfo[] {
    this.evictExpired();
    return [...this.sessions.values()].map((session) => this.toPublic(session));
  }

  private touch(session: HomeboxSession): void {
    this.sessions.delete(session.sessionKey);
    this.sessions.set(session.sessionKey, session);
  }

  /**
   * Removes the least recently used session of the user with the most sessions, counting the new one.
   * One user can then fill the store only at their own expense.
   */
  private evictForOwner(newOwnerId: string | undefined): boolean {
    const counts = new Map<string | undefined, number>([[newOwnerId, 1]]);
    const candidates = [...this.sessions.values()].filter((session) => !session.pinned);
    for (const { ownerId } of candidates) counts.set(ownerId, (counts.get(ownerId) ?? 0) + 1);
    const highest = Math.max(...candidates.map(({ ownerId }) => counts.get(ownerId) ?? 0));
    const evicted = candidates.find(({ ownerId }) => counts.get(ownerId) === highest);
    if (!evicted) return false;
    logEvent("warn", "session_evicted", { session: sessionLabel(evicted.sessionKey) });
    return this.sessions.delete(evicted.sessionKey);
  }

  private evictExpired(now = Date.now()): void {
    for (const [sessionKey, session] of this.sessions) {
      if (isExpired(session, now)) this.sessions.delete(sessionKey);
    }
  }

  private toPublic(session: HomeboxSession): PublicSessionInfo {
    return {
      sessionKey: session.sessionKey,
      username: session.username,
      expiresAt: session.expiresAt,
      hasAttachmentToken: Boolean(session.attachmentToken),
      createdAt: session.createdAt,
      refreshedAt: session.refreshedAt,
    };
  }
}

function isExpired(session: HomeboxSession, now: number): boolean {
  if (!session.expiresAt) return false;
  const expiresAt = Date.parse(session.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= now;
}

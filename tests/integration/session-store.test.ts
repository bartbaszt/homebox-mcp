import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRuntime, startServer, type StartedServer } from "../../src/server.js";
import { SessionStore } from "../../src/session-store.js";
import { json, startMockHomebox, type MockHomeboxHandler, type MockHomeboxServer } from "../support/mock-homebox.js";
import { testConfig } from "../support/oauth.js";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("session store", () => {
  const add = (sessions: SessionStore, ownerId: string, sessionKey?: string): string => sessions.set({ token: `Bearer ${ownerId}`, ownerId, sessionKey }).sessionKey;
  const keys = (sessions: SessionStore): string[] => sessions.list().map((session) => session.sessionKey).sort();

  it("removes expired sessions", () => {
    const sessions = new SessionStore(1);
    sessions.set({ sessionKey: "expired", token: "Bearer expired", expiresAt: "2000-01-01T00:00:00.000Z" });

    expect(() => sessions.get("expired")).toThrow(/^Session expired\. Sign in to Homebox again/);
    expect(sessions.list()).toEqual([]);
  });

  it("does not repeat an unknown sessionKey in its error", () => {
    expect(() => new SessionStore(1).get("mistyped-secret")).toThrow(/^Unknown sessionKey\. Sign in to Homebox again and use the new sessionKey\.$/);
  });

  it("accepts new sessions when it is full of sessions without an expiry date", () => {
    const sessions = new SessionStore(3);
    for (let index = 0; index < 10; index += 1) add(sessions, "alice", `alice-${index}`);

    expect(keys(sessions)).toEqual(["alice-7", "alice-8", "alice-9"]);
  });

  it("evicts from the user with the most sessions and keeps idle sessions of others", () => {
    const sessions = new SessionStore(5);
    add(sessions, "bob", "bob");
    for (let index = 0; index < 20; index += 1) add(sessions, "alice", `alice-${index}`);
    add(sessions, "carol", "carol");

    expect(keys(sessions)).toEqual(["alice-17", "alice-18", "alice-19", "bob", "carol"]);
  });

  it("counts the new session, so a tie costs the user who adds one", () => {
    const sessions = new SessionStore(4);
    for (const key of ["alice-1", "alice-2"]) add(sessions, "alice", key);
    for (const key of ["bob-1", "bob-2", "bob-3"]) add(sessions, "bob", key);

    expect(keys(sessions)).toEqual(["alice-1", "alice-2", "bob-2", "bob-3"]);
  });

  it("evicts the least recently used session of a user", () => {
    const sessions = new SessionStore(2);
    add(sessions, "alice", "first");
    add(sessions, "alice", "second");
    sessions.get("first");
    add(sessions, "alice", "third");

    expect(keys(sessions)).toEqual(["first", "third"]);
  });

  it("replaces a session with the same key without evicting another one", () => {
    const sessions = new SessionStore(2);
    add(sessions, "alice", "first");
    add(sessions, "alice", "second");
    add(sessions, "alice", "second");

    expect(keys(sessions)).toEqual(["first", "second"]);
  });

  it("never evicts a pinned session", () => {
    const sessions = new SessionStore(1);
    sessions.set({ sessionKey: "default", token: "Bearer default", pinned: true });

    expect(() => add(sessions, "alice")).toThrow(/Session capacity \(1\) reached/);
    expect(keys(sessions)).toEqual(["default"]);
  });

  it("keeps the configured stdio session when the store fills up", () => {
    const { sessions } = createRuntime({ ...testConfig("http://127.0.0.1:1"), transport: "stdio", homeboxToken: "hb_default" });
    for (let index = 0; index < 1_100; index += 1) add(sessions, "alice");

    expect(sessions.list()).toHaveLength(1_000);
    expect(sessions.get("default").token).toBe("hb_default");
  });
});

describe("session tools", () => {
  let mock: MockHomeboxServer | undefined;
  let started: StartedServer | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    await started?.close();
    await mock?.close();
    client = undefined;
    started = undefined;
    mock = undefined;
  });

  const callTool = async (handler: MockHomeboxHandler, name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    mock = await startMockHomebox(handler);
    started = await startServer(testConfig(mock.url));
    client = new Client({ name: "session-test", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  };
  const storedSessions = (): unknown[] => started!.state.sessions.list();

  it("stores a registered token with its Homebox user and does not return the user ID", async () => {
    const result = await callTool((_req, res) => json(res, 200, { item: { id: "user-1" } }), "homebox_register_token", { token: "hb_key" });
    const { sessionKey } = result.structuredContent as { sessionKey: string };

    expect(started!.state.sessions.get(sessionKey)).toMatchObject({ token: "hb_key", ownerId: "user-1" });
    expect(JSON.stringify(result)).not.toContain("user-1");
  });

  it.each([
    ["a token that Homebox rejects", 401, { error: "valid authorization token is required" }],
    ["a response without a user ID", 200, {}],
  ])("does not store %s", async (_name, status, body) => {
    const result = await callTool((_req, res) => json(res, status, body), "homebox_register_token", { token: "hb_unknown" });

    expect(result.isError).toBe(true);
    expect(storedSessions()).toEqual([]);
  });

  it("rejects an expiry date that cannot be parsed", async () => {
    const result = await callTool((_req, res) => json(res, 200, { item: { id: "user-1" } }), "homebox_register_token", { token: "hb_key", expiresAt: "not-a-date" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("expiresAt must be a valid date");
    expect(mock!.requests).toEqual([]);
  });

  it("logs out the new Homebox token when the user cannot be read after login", async () => {
    const result = await callTool((req, res) => {
      if (req.path === "/api/v1/users/login") return json(res, 200, { token: "Bearer new-token" });
      if (req.path === "/api/v1/users/logout") return json(res, 200, {});
      return json(res, 500, { error: "broken" });
    }, "homebox_login", { username: "user@example.com", password: "secret" });

    expect(result.isError).toBe(true);
    expect(storedSessions()).toEqual([]);
    expect(mock!.requests.at(-1)).toMatchObject({ method: "POST", path: "/api/v1/users/logout", headers: { authorization: "Bearer new-token" } });
  });
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { HomeboxMcpError, toSafeError } from "../../src/errors.js";
import { logEvent, sessionLabel } from "../../src/log.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";
import { createOAuthGrant, oauthTestConfig, refreshGrant, registerOAuthClient, submitConsent, testConfig } from "../support/oauth.js";

type LogLine = Record<string, unknown>;

let log: MockInstance<typeof console.error>;
let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;

beforeEach(() => {
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await started?.close();
  await mock?.close();
  started = undefined;
  mock = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const logText = (): string => log.mock.calls.map(([line]) => String(line)).join("\n");
const logLines = (event: string): LogLine[] =>
  log.mock.calls.map(([line]) => JSON.parse(String(line)) as LogLine).filter((line) => line.event === event);

describe("log lines", () => {
  it("are single JSON objects", () => {
    logEvent("warn", "test_shape", { count: 2, ok: true, missing: undefined, text: "two\nlines" });

    expect(logText()).not.toContain("\n");
    expect(logLines("test_shape")).toEqual([
      { time: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) as string, level: "warn", event: "test_shape", count: 2, ok: true, text: "two\nlines" },
    ]);
  });

  it("hide secrets and cut long values", () => {
    const secret = "s".repeat(43);

    logEvent("error", "test_redaction", {
      header: "Authorization: Bearer abc.def-ghi",
      oauth: `access_${secret} refresh_${secret} code_${secret}`,
      apiKey: "key hb_abcdef123",
      harmless: "access_level is fine",
      long: "x".repeat(5_000),
    });

    expect(logLines("test_redaction")[0]).toMatchObject({
      header: "Authorization: [redacted]",
      oauth: "[redacted] [redacted] [redacted]",
      apiKey: "key [redacted]",
      harmless: "access_level is fine",
      long: "x".repeat(4_000),
    });
  });

  it("are limited per event and report how many were left out", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let index = 0; index < 25; index += 1) logEvent("warn", "test_flood", { index });
    logEvent("warn", "test_flood_other");

    expect(logLines("test_flood")).toHaveLength(20);
    expect(logLines("test_flood_other")).toHaveLength(1);

    vi.setSystemTime(Date.now() + 60_000);
    logEvent("warn", "test_flood", { index: 25 });
    logEvent("warn", "test_flood", { index: 26 });

    expect(logLines("test_flood").slice(20)).toMatchObject([{ index: 25, suppressed: 5 }, { index: 26 }]);
    expect(logLines("test_flood")[21]).not.toHaveProperty("suppressed");
  });

  it("name a session without its key", () => {
    expect(sessionLabel("session-key")).toMatch(/^[0-9a-f]{12}$/);
    expect(sessionLabel("session-key")).not.toBe(sessionLabel("other-key"));
    expect(sessionLabel(undefined)).toBeUndefined();
  });

  it("keep the details of an unexpected error that the client does not see", () => {
    const safe = toSafeError(new TypeError("cannot read x"));
    toSafeError(new HomeboxMcpError("validation", "Known problem"));

    expect(JSON.stringify(safe)).not.toContain("cannot read x");
    expect(logLines("unexpected_error")).toMatchObject([{ level: "error", error: expect.stringMatching(/TypeError: cannot read x\n\s+at /) as string }]);
  });
});

describe("server events", () => {
  function callStatusTool(url: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "homebox_status", arguments: {} } }),
    });
  }

  it("follow an OAuth connection without revealing a secret", async () => {
    let logins = 0;
    mock = await startMockHomebox((req, res) => {
      if (req.path === "/api/v1/users/login" && ++logins > 1) return json(res, 200, { token: "Bearer homebox-session-secret", expiresAt: "2030-01-01T00:00:00Z" });
      return json(res, 401, { error: "unauthorized" });
    });
    started = await startServer(oauthTestConfig(mock.url));
    const origin = new URL(started.url).origin;
    const password = "wrong-horse-battery";

    const clientId = await registerOAuthClient(origin, "log test");
    const rejected = await submitConsent(origin, started.url, clientId, { password });
    expect(rejected.status).toBe(401);
    const expired = await createOAuthGrant(origin, started.url, "expired in Homebox");
    await refreshGrant(origin, started.url, expired.clientId, expired.refreshToken);
    const revoked = await createOAuthGrant(origin, started.url, "revoked by the client");
    await fetch(`${origin}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: revoked.clientId, token: revoked.refreshToken }),
    });

    expect(logLines("oauth_login_failed")).toMatchObject([{ level: "warn", clientId, reason: "auth", homeboxStatus: 401 }]);
    const granted = logLines("oauth_access_granted");
    expect(granted).toMatchObject([
      { level: "info", clientId: expired.clientId, redirectHost: "127.0.0.1", session: expect.stringMatching(/^[0-9a-f]{12}$/) as string },
      { level: "info", clientId: revoked.clientId },
    ]);
    expect(logLines("oauth_refresh_failed")).toMatchObject([{ clientId: expired.clientId, session: granted[0]?.session, grantRevoked: true, reason: "auth", homeboxStatus: 401 }]);
    expect(logLines("oauth_access_revoked")).toMatchObject([{ clientId: revoked.clientId, session: granted[1]?.session }]);

    const text = logText();
    for (const secret of [password, "user@example.com", "homebox-session-secret", expired.accessToken, expired.refreshToken, revoked.accessToken, revoked.refreshToken]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/\b(?:access|refresh|code)_[A-Za-z0-9_-]{40,}/);
  });

  it("report a wrong API token, but not a client that has not sent one yet", async () => {
    started = await startServer(testConfig("http://127.0.0.1:1", "mcp-secret"));

    await (await callStatusTool(started.url)).text();
    expect(logLines("mcp_auth_failed")).toEqual([]);

    await (await callStatusTool(started.url, { authorization: "Bearer guessed-value" })).text();
    expect(logLines("mcp_auth_failed")).toMatchObject([{ level: "warn", ip: expect.stringContaining("127.0.0.1") as string }]);
    expect(logText()).not.toContain("guessed-value");
  });

  it("report a reached rate limit once", async () => {
    started = await startServer({ ...testConfig("http://127.0.0.1:1", "mcp-secret"), ipRateLimitPerMinute: 1 });

    const statuses: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const response = await callStatusTool(started.url);
      statuses.push(response.status);
      await response.text();
    }

    expect(statuses).toEqual([401, 429, 429, 429]);
    expect(logLines("rate_limited")).toMatchObject([{ level: "warn", path: "/mcp", allClients: false }]);
  });

  it("point out once that a reverse proxy is not trusted yet", async () => {
    started = await startServer(testConfig("http://127.0.0.1:1", "mcp-secret"));
    const health = `${new URL(started.url).origin}/health`;

    for (let index = 0; index < 3; index += 1) await (await fetch(health, { headers: { "x-forwarded-for": "203.0.113.7" } })).text();

    expect(logLines("proxy_header_ignored")).toMatchObject([{ hint: expect.stringContaining("HOMEBOX_MCP_TRUST_PROXY") as string }]);
  });

  it("report a rejected web page", async () => {
    started = await startServer(testConfig("http://127.0.0.1:1"));

    await (await callStatusTool(started.url, { origin: "https://evil.example" })).text();

    expect(logLines("web_origin_rejected")).toMatchObject([{ level: "warn", origin: "https://evil.example" }]);
  });

  it("record confirmed destructive tool calls and their outcome", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.path === "/api/v1/users/login") return json(res, 200, { token: "Bearer homebox-session-secret", expiresAt: "2030-01-01T00:00:00Z" });
      if (req.path === "/api/v1/users/self") return json(res, 200, { item: { id: "user-1" } });
      if (req.method === "DELETE" && req.path === "/api/v1/entities/item-1") {
        res.statusCode = 204;
        return res.end();
      }
      return json(res, 500, { error: "broken" });
    });
    started = await startServer(testConfig(mock.url));
    const client = new Client({ name: "log-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(started.url)));
    const login = await client.callTool({ name: "homebox_login", arguments: { username: "user@example.com", password: "secret" } });
    const sessionKey = (login.structuredContent as { sessionKey: string }).sessionKey;
    const call = (name: string, args: Record<string, unknown>): Promise<unknown> => client.callTool({ name, arguments: { sessionKey, ...args } });

    await call("homebox_delete_item", { itemId: "item-1" });
    await call("homebox_api_request", { method: "GET", path: "/api/v1/status" });
    expect(logLines("destructive_tool")).toEqual([]);

    await call("homebox_delete_item", { itemId: "item-1", confirm: true });
    await call("homebox_delete_item", { itemId: "item-2", confirm: true });
    await call("homebox_api_request", { method: "DELETE", path: "/api/v1/entities/item-1", confirm: true });
    await client.close();

    const session = sessionLabel(sessionKey);
    expect(logLines("destructive_tool")).toMatchObject([
      { level: "info", tool: "homebox_delete_item", ok: true, session },
      { level: "info", tool: "homebox_delete_item", ok: false, session },
      { level: "info", tool: "homebox_api_request", method: "DELETE", ok: true, session },
    ]);
    expect(logText()).not.toContain(sessionKey);
    expect(logText()).not.toContain("homebox-session-secret");
  });
});

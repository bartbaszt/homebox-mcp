import type { ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";
import { createOAuthGrant, oauthTestConfig, refreshGrant, registerOAuthClient, submitConsent, testConfig } from "../support/oauth.js";

type Answer = (res: ServerResponse) => unknown;

const LOGIN_PATH = "/api/v1/users/login";
const REFRESH_PATH = "/api/v1/users/refresh";
const loginOk: Answer = (res) => json(res, 200, { token: "Bearer oauth-homebox-token", expiresAt: "2030-01-01T00:00:00Z" });
const refreshOk: Answer = (res) => json(res, 200, { token: "Bearer refreshed-token", expiresAt: "2031-01-01T00:00:00Z" });
const status = (code: number): Answer => (res) => json(res, code, { error: "homebox answer" });
const maintenancePage: Answer = (res) => {
  res.setHeader("content-type", "text/html");
  res.end("<html><body>Down for maintenance</body></html>");
};

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;

afterEach(async () => {
  await started?.close();
  await mock?.close();
  started = undefined;
  mock = undefined;
});

async function startOAuthServer(answers: { login?: Answer; refresh?: Answer } = {}): Promise<{ origin: string; resource: string; server: StartedServer }> {
  mock = await startMockHomebox((req, res) => {
    if (req.path === LOGIN_PATH) return (answers.login ?? loginOk)(res);
    if (req.path === REFRESH_PATH) return (answers.refresh ?? refreshOk)(res);
    return json(res, 404, { error: `${req.method} ${req.path}` });
  });
  started = await startServer(oauthTestConfig(mock.url));
  return { origin: new URL(started.url).origin, resource: started.url, server: started };
}

function callStatusTool(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "homebox_status", arguments: {} } }),
  });
}

function revoke(origin: string, fields: Record<string, string>): Promise<Response> {
  return fetch(`${origin}/oauth/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

describe("web pages and a server without authentication", () => {
  async function startOpenServer(apiToken?: string): Promise<string> {
    mock = await startMockHomebox((_req, res) => json(res, 200, { health: true }));
    started = await startServer(testConfig(mock.url, apiToken));
    return started.url;
  }

  it.each(["http://rebound.example.com:3000", "https://evil.example", "http://localhost.evil.example"])("rejects a page on %s", async (origin) => {
    const url = await startOpenServer();

    const response = await callStatusTool(url, { origin });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: expect.stringContaining("HOMEBOX_MCP_API_TOKEN") as string });
    expect(mock?.requests).toEqual([]);
  });

  it.each([undefined, "null", "http://localhost:5173", "http://app.localhost", "http://127.0.0.1:6274", "http://[::1]:6274", "http://192.168.1.20:8080", "chrome-extension://abcdefgh"])(
    "still serves a client with the origin %s",
    async (origin) => {
      const url = await startOpenServer();

      const response = await callStatusTool(url, origin === undefined ? {} : { origin });

      expect(response.status).toBe(200);
      await response.text();
      expect(mock?.requests).toHaveLength(1);
    },
  );

  it("leaves a server with an API token to its own authentication", async () => {
    const url = await startOpenServer("mcp-secret");

    const response = await callStatusTool(url, { origin: "https://evil.example", authorization: "Bearer mcp-secret" });

    expect(response.status).toBe(200);
    await response.text();
  });
});

describe("requests other than POST on the MCP endpoint", () => {
  it.each(["GET", "DELETE"])("answers an authenticated %s without opening a stream", async (method) => {
    started = await startServer(testConfig("http://127.0.0.1:1", "mcp-secret"));

    const response = await fetch(started.url, {
      method,
      headers: { accept: "text/event-stream", authorization: "Bearer mcp-secret" },
      signal: AbortSignal.timeout(3_000),
    });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    await expect(response.json()).resolves.toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32_000 } });
  });

  it("asks for authentication first, because clients probe with GET", async () => {
    const { resource } = await startOAuthServer();

    const response = await fetch(resource, { headers: { accept: "text/event-stream" } });

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
    await response.text();
  });

  it("does not disturb the official client", async () => {
    started = await startServer(testConfig("http://127.0.0.1:1", "mcp-secret"));
    const client = new Client({ name: "stream-probe", version: "1.0.0" });
    const errors: Error[] = [];
    client.onerror = (error) => void errors.push(error);

    await client.connect(new StreamableHTTPClientTransport(new URL(started.url), { requestInit: { headers: { authorization: "Bearer mcp-secret" } } }));
    const { tools } = await client.listTools();
    await client.close();

    expect(tools.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });
});

describe("OAuth login form", () => {
  it.each([
    ["checked", { stayLoggedIn: "true" }, true],
    ["unchecked", {}, false],
  ])("respects the %s stay-logged-in box", async (_state, fields, expected) => {
    const { origin, resource } = await startOAuthServer();
    const clientId = await registerOAuthClient(origin, "stay logged in");

    const response = await submitConsent(origin, resource, clientId, fields as Record<string, string>);

    expect(response.status).toBe(302);
    expect(mock?.requests.find((request) => request.path === LOGIN_PATH)?.body).toMatchObject({ stayLoggedIn: expected });
  });

  it.each([
    ["rejects the password", status(401), 401, "Check username and password."],
    ["is broken", status(500), 502, "unexpected answer"],
    ["is blocked by a proxy", status(403), 502, "unexpected answer"],
    ["shows a maintenance page", maintenancePage, 502, "unexpected answer"],
    ["throttles logins", status(429), 429, "too many login attempts"],
  ])("explains what happened when Homebox %s", async (_case, login, expectedStatus, expectedText) => {
    const { origin, resource } = await startOAuthServer({ login });
    const clientId = await registerOAuthClient(origin, "login failures");

    const response = await submitConsent(origin, resource, clientId);
    const page = await response.text();

    expect(response.status).toBe(expectedStatus);
    expect(page).toContain(expectedText);
    if (expectedStatus !== 401) expect(page).not.toContain("Check username and password");
  });

  it("explains that Homebox cannot be reached", async () => {
    started = await startServer(oauthTestConfig("http://127.0.0.1:1"));
    const origin = new URL(started.url).origin;
    const clientId = await registerOAuthClient(origin, "unreachable");

    const response = await submitConsent(origin, started.url, clientId);

    expect(response.status).toBe(503);
    await expect(response.text()).resolves.toContain("Homebox could not be reached.");
  });

  it("names missing credentials without asking Homebox", async () => {
    const { origin, resource } = await startOAuthServer();
    const clientId = await registerOAuthClient(origin, "missing password");

    const response = await submitConsent(origin, resource, clientId, { password: "" });

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toContain("username and password are required");
    expect(mock?.requests).toEqual([]);
  });
});

describe("OAuth refresh while Homebox gives an unclear answer", () => {
  it.each([
    ["403", status(403)],
    ["404", status(404)],
    ["429", status(429)],
    ["a page without a token", maintenancePage],
  ])("keeps the connection after %s", async (_case, unclear) => {
    let attempts = 0;
    const { origin, resource, server } = await startOAuthServer({ refresh: (res) => (++attempts === 1 ? unclear : refreshOk)(res) });
    const grant = await createOAuthGrant(origin, resource, "unclear refresh");

    const failed = await refreshGrant(origin, resource, grant.clientId, grant.refreshToken);

    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("5");
    await expect(failed.json()).resolves.toMatchObject({ error: "temporarily_unavailable" });
    expect(server.state.oauth.validateAccessToken(grant.accessToken, resource)).toBeDefined();
    const retried = await refreshGrant(origin, resource, grant.clientId, grant.refreshToken);
    expect(retried.status).toBe(200);
    await retried.text();
  });
});

describe("OAuth token revocation", () => {
  it("is announced in the metadata", async () => {
    const { origin } = await startOAuthServer();

    const metadata = await fetch(`${origin}/.well-known/oauth-authorization-server`);

    await expect(metadata.json()).resolves.toMatchObject({ revocation_endpoint: `${origin}/oauth/revoke`, revocation_endpoint_auth_methods_supported: ["none"] });
  });

  it.each(["accessToken", "refreshToken"] as const)("ends the whole connection for its %s and no other", async (kind) => {
    const { origin, resource, server } = await startOAuthServer();
    const grant = await createOAuthGrant(origin, resource, "revoked");
    const other = await createOAuthGrant(origin, resource, "untouched");

    const response = await revoke(origin, { client_id: grant.clientId, token: grant[kind] });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");
    const mcp = await callStatusTool(resource, { authorization: `Bearer ${grant.accessToken}` });
    expect(mcp.status).toBe(401);
    await mcp.text();
    const refreshed = await refreshGrant(origin, resource, grant.clientId, grant.refreshToken);
    expect(refreshed.status).toBe(400);
    await expect(refreshed.json()).resolves.toMatchObject({ error: "invalid_grant" });
    expect(server.state.oauth.validateAccessToken(other.accessToken, resource)).toBeDefined();
  });

  it("accepts an unknown token, as RFC 7009 requires", async () => {
    const { origin, resource } = await startOAuthServer();
    const grant = await createOAuthGrant(origin, resource, "unknown token");

    const response = await revoke(origin, { client_id: grant.clientId, token: "access_unknown" });

    expect(response.status).toBe(200);
    await response.text();
  });

  it("refuses the token of another client and keeps it valid", async () => {
    const { origin, resource, server } = await startOAuthServer();
    const grant = await createOAuthGrant(origin, resource, "owner");
    const stranger = await registerOAuthClient(origin, "stranger");

    const response = await revoke(origin, { client_id: stranger, token: grant.refreshToken });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_grant" });
    expect(server.state.oauth.validateAccessToken(grant.accessToken, resource)).toBeDefined();
  });

  it("needs a token", async () => {
    const { origin } = await startOAuthServer();

    const response = await revoke(origin, { client_id: "client" });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_request" });
  });

  it("is not undone by a refresh that was already running", async () => {
    let answerRefresh = (): void => {};
    const held = new Promise<void>((resolve) => {
      answerRefresh = resolve;
    });
    const { origin, resource } = await startOAuthServer({
      refresh: async (res) => {
        await held;
        refreshOk(res);
      },
    });
    const grant = await createOAuthGrant(origin, resource, "revoked during refresh");

    const refreshing = refreshGrant(origin, resource, grant.clientId, grant.refreshToken);
    await vi.waitFor(() => expect(mock?.requests.some((request) => request.path === REFRESH_PATH)).toBe(true));
    const revoked = await revoke(origin, { client_id: grant.clientId, token: grant.accessToken });
    answerRefresh();
    const refreshed = await refreshing;

    expect(revoked.status).toBe(200);
    expect(refreshed.status).toBe(400);
    await expect(refreshed.json()).resolves.toMatchObject({ error: "invalid_grant" });
  });
});

describe("rate limits with many client addresses", () => {
  const from = (address: string): Record<string, string> => ({ "x-forwarded-for": address });

  it("does not let other addresses use up the limit of a client on the MCP endpoint", async () => {
    started = await startServer({ ...testConfig("http://127.0.0.1:1", "mcp-secret"), trustProxy: ["127.0.0.1"], ipRateLimitPerMinute: 2 });
    const send = async (address: string): Promise<number> => {
      const response = await callStatusTool((started as StartedServer).url, from(address));
      await response.text();
      return response.status;
    };

    const others = await Promise.all(Array.from({ length: 40 }, (_, index) => send(`10.0.0.${index + 1}`)));

    expect(new Set(others)).toEqual(new Set([401]));
    expect([await send("10.0.1.1"), await send("10.0.1.1"), await send("10.0.1.1")]).toEqual([401, 401, 429]);
  });

  it("still slows down password guessing from many addresses", async () => {
    const config = oauthTestConfig("http://127.0.0.1:1");
    started = await startServer({ ...config, trustProxy: ["127.0.0.1"], oauth: { ...config.oauth, publicUrl: "http://127.0.0.1/mcp" } });
    const origin = new URL(started.url).origin;
    const submit = async (address: string): Promise<number> => {
      const response = await fetch(`${origin}/oauth/authorize`, { method: "POST", headers: from(address) });
      await response.text();
      return response.status;
    };

    const guesses = await Promise.all(Array.from({ length: 100 }, (_, index) => submit(`10.0.0.${index + 1}`)));

    expect(guesses).not.toContain(429);
    expect(await submit("10.0.1.1")).toBe(429);
  });
});

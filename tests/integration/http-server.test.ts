import { createHash } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import { type AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";
import { oauthTestConfig, testConfig } from "../support/oauth.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;

afterEach(async () => {
  await started?.close();
  await mock?.close();
  started = undefined;
  mock = undefined;
});

describe("HTTP MCP server", () => {
  it("requires MCP API token when configured", async () => {
    mock = await startMockHomebox((_req, res) => json(res, 200, { ok: true }));
    started = await startServer(testConfig(mock.url, "mcp-secret"));

    const response = await fetch(started.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });

    expect(response.status).toBe(401);
  });

  it("keeps large parsers route-scoped and returns parser-specific status codes", async () => {
    const config = { ...oauthTestConfig("http://127.0.0.1:1"), apiToken: "mcp-secret", maxUploadBytes: 128 };
    started = await startServer(config);
    const origin = new URL(started.url).origin;

    const malformedRegistration = await fetch(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformedRegistration.status).toBe(400);

    const oversizedRegistration = await fetch(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "x".repeat(70 * 1024), redirect_uris: ["http://127.0.0.1/callback"] }),
    });
    expect(oversizedRegistration.status).toBe(413);

    const oversizedMcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { padding: "x".repeat(512) } });
    const unauthenticatedOversizedMcp = await fetch(started.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedMcpBody,
    });
    expect(unauthenticatedOversizedMcp.status).toBe(401);

    const malformedMcp = await fetch(started.url, {
      method: "POST",
      headers: { authorization: "Bearer mcp-secret", "content-type": "application/json" },
      body: "{",
    });
    expect(malformedMcp.status).toBe(400);

    const oversizedMcp = await fetch(started.url, {
      method: "POST",
      headers: { authorization: "Bearer mcp-secret", "content-type": "application/json" },
      body: oversizedMcpBody,
    });
    expect(oversizedMcp.status).toBe(413);
  });

  it("emits CORS headers only for allowlisted browser origins", async () => {
    const config: AppConfig = { ...testConfig("http://127.0.0.1:1", "mcp-secret"), allowedOrigins: ["https://app.example.com"] };
    started = await startServer(config);
    const origin = new URL(started.url).origin;

    const preflight = await fetch(started.url, {
      method: "OPTIONS",
      headers: { origin: "https://app.example.com", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(preflight.headers.get("access-control-max-age")).toBe("600");
    expect(preflight.headers.get("vary")).toContain("Origin");

    const foreign = await fetch(started.url, { method: "OPTIONS", headers: { origin: "https://evil.example.com", "access-control-request-method": "POST" } });
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    expect(foreign.status).toBe(401);

    const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource`, { headers: { origin: "https://app.example.com" } });
    expect(metadata.headers.get("access-control-allow-origin")).toBe("https://app.example.com");

    const authorized = await fetch(started.url, {
      method: "POST",
      headers: {
        origin: "https://app.example.com",
        authorization: "Bearer mcp-secret",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cors-test", version: "0.1.0" } } }),
    });
    expect(authorized.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(authorized.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    await authorized.body?.cancel();
  });

  it("sends no CORS headers when no browser origin is allowlisted", async () => {
    started = await startServer(testConfig("http://127.0.0.1:1", "mcp-secret"));
    const preflight = await fetch(started.url, { method: "OPTIONS", headers: { origin: "https://app.example.com", "access-control-request-method": "POST" } });
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    expect(preflight.status).toBe(401);
  });

  it("does not expose the configured Homebox URL in public health", async () => {
    await expect(startServer(testConfig("http://user:secret@internal.homebox.local"))).rejects.toThrow(/credentials/);
    started = await startServer(testConfig("http://internal.homebox.local"));
    const health = (await (await fetch(`${new URL(started.url).origin}/health`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ ok: true, homeboxConfigured: true });
    expect(JSON.stringify(health)).not.toContain("internal.homebox.local");
    expect(health).not.toHaveProperty("homeboxBaseUrl");
  });

  it("serves Homebox tools over Streamable HTTP", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "GET" && req.path === "/api/v1/status") {
        json(res, 200, { health: true, build: { version: "0.26.1" } });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/currencies") {
        expect(req.headers.authorization).toBeUndefined();
        json(res, 200, [{ code: "USD", decimals: 2, local: "US dollar", name: "United States Dollar", symbol: "$" }]);
        return;
      }
      if (req.method === "POST" && req.path === "/api/v1/users/login") {
        json(res, 200, { token: "Bearer user-token", expiresAt: "2030-01-01T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/users/self") {
        json(res, 200, { item: { id: "user-1" } });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/entities") {
        expect(req.headers.authorization).toBe("Bearer user-token");
        json(res, 200, { page: 1, pageSize: 1, total: 1, items: [{ id: "entity-1", name: "Drill" }] });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/entity-types") {
        expect(req.headers.authorization).toBe("Bearer user-token");
        json(res, 200, [{ id: "type-1", name: "Item" }]);
        return;
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    started = await startServer(testConfig(mock.url, "mcp-secret"));

    const client = new Client({ name: "homebox-mcp-test", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: "Bearer mcp-secret" } },
    });
    await client.connect(transport);

    const status = await client.callTool({ name: "homebox_status", arguments: {} });
    expect(status.structuredContent).toMatchObject({ health: true });

    const currencies = await client.callTool({ name: "homebox_list_currencies", arguments: {} });
    expect(currencies.structuredContent).toMatchObject({ data: [{ code: "USD", decimals: 2 }] });

    const login = await client.callTool({ name: "homebox_login", arguments: { username: "user@example.com", password: "secret" } });
    const sessionKey = (login.structuredContent as { sessionKey?: unknown } | undefined)?.sessionKey;
    expect(typeof sessionKey).toBe("string");

    const items = await client.callTool({ name: "homebox_list_items", arguments: { sessionKey, pageSize: 1 } });
    expect(items.structuredContent).toMatchObject({ total: 1 });

    const locations = await client.callTool({ name: "homebox_list_locations", arguments: { sessionKey } });
    expect(locations.structuredContent).toMatchObject({ total: 1 });

    const entityTypes = await client.callTool({ name: "homebox_list_entity_types", arguments: { sessionKey } });
    expect(entityTypes.structuredContent).toMatchObject({ data: [{ id: "type-1" }] });

    await client.close();
  });

  it("supports OAuth connection auth without homebox_login tool calls", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "POST" && req.path === "/api/v1/users/login") {
        json(res, 200, { token: "Bearer oauth-homebox-token", expiresAt: "2030-01-01T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/users/refresh") {
        expect(req.headers.authorization).toBe("Bearer oauth-homebox-token");
        json(res, 200, { token: "Bearer refreshed-oauth-homebox-token", expiresAt: "2031-01-01T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/entities") {
        expect(req.headers.authorization).toBe("Bearer refreshed-oauth-homebox-token");
        json(res, 200, { page: 1, pageSize: 1, total: 1, items: [{ id: "entity-oauth", name: "OAuth Drill" }] });
        return;
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    started = await startServer(oauthTestConfig(mock.url));
    const origin = new URL(started.url).origin;
    const redirectUri = "http://127.0.0.1/callback";
    const resource = started.url;

    const unauthorized = await fetch(started.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource");

    const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource`);
    await expect(metadata.json()).resolves.toMatchObject({ resource, authorization_servers: [origin] });

    const registration = await fetch(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT test", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    });
    expect(registration.status).toBe(201);
    const registered = (await registration.json()) as { client_id: string };

    const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012345678901234567890123456789";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const badAuthorize = await fetch(`${origin}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${origin}/wrong-resource`,
        action: "allow",
        username: "user@example.com",
        password: "secret",
      }),
    });
    expect(badAuthorize.status).toBe(400);
    await expect(badAuthorize.json()).resolves.toMatchObject({ error: "invalid_target" });

    const authorize = await fetch(`${origin}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource,
        state: "state-1",
        action: "allow",
        username: "user@example.com",
        password: "secret",
      }),
    });
    expect(authorize.status).toBe(302);
    const callback = new URL(authorize.headers.get("location") ?? "");
    expect(callback.searchParams.get("state")).toBe("state-1");
    const code = callback.searchParams.get("code") ?? "";
    expect(code).toMatch(/^code_/);

    const tokenResponse = await fetch(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
        resource,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = (await tokenResponse.json()) as { access_token: string; refresh_token: string; token_type: string };
    expect(tokens.token_type).toBe("Bearer");
    const grantSession = started.state.oauth.validateAccessToken(tokens.access_token, resource);
    expect(grantSession?.sessionKey).toMatch(/^oauth:[0-9a-f-]{36}$/);
    expect(grantSession?.sessionKey).not.toBe(`oauth:${registered.client_id}`);

    const refreshResponse = await fetch(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: registered.client_id,
        refresh_token: tokens.refresh_token,
        resource,
      }),
    });
    expect(refreshResponse.status).toBe(200);
    const refreshedTokens = (await refreshResponse.json()) as { access_token: string };
    expect(started.state.oauth.validateAccessToken(refreshedTokens.access_token, resource)?.sessionKey).toBe(grantSession?.sessionKey);

    const client = new Client({ name: "homebox-mcp-oauth-test", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: `Bearer ${refreshedTokens.access_token}` } },
    });
    await client.connect(transport);

    const items = await client.callTool({ name: "homebox_list_items", arguments: { pageSize: 1 } });
    expect(items.structuredContent).toMatchObject({ total: 1 });

    const rejectedSessionOverride = await client.callTool({ name: "homebox_list_items", arguments: { sessionKey: "other-session", pageSize: 1 } });
    expect(rejectedSessionOverride.isError).toBe(true);
    expect(JSON.stringify(rejectedSessionOverride.content)).toMatch(/Unrecognized key.*sessionKey/);

    await client.close();
  });
});

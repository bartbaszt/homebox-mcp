import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OAuthStore } from "../../src/oauth-store.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { json, startMockHomebox, type MockHomeboxServer } from "../support/mock-homebox.js";
import { createOAuthGrant, oauthTestConfig, refreshGrant } from "../support/oauth.js";

let mock: MockHomeboxServer | undefined;
let started: StartedServer | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  await started?.close();
  await mock?.close();
  started = undefined;
  mock = undefined;
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe("OAuth grants and persistence", () => {
  it("keeps a grant active while only a refresh token remains", () => {
    const store = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600 });
    const resource = "https://mcp.example.com/mcp";
    const session = { sessionKey: "oauth:grant-1", token: "Bearer homebox-token", createdAt: new Date().toISOString() };
    const tokens = store.issueTokens({ clientId: "client-1", resource, session });

    expect(store.hasActiveGrant("oauth:grant-1")).toBe(true);
    expect(store.hasActiveGrant("oauth:unknown")).toBe(false);

    const rotation = store.beginRefreshTokenRotation({ clientId: "client-1", refreshToken: tokens.refreshToken });
    store.abortRefreshTokenRotation(rotation.handle, { revokeGrant: true });
    expect(store.hasActiveGrant("oauth:grant-1")).toBe(false);
  });

  it("consumes OAuth refresh tokens atomically", () => {
    const store = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600 });
    const tokens = store.issueTokens({
      clientId: "client-1",
      resource: "https://mcp.example.com/mcp",
      session: { sessionKey: "oauth:client-1", token: "Bearer homebox-token", createdAt: new Date().toISOString() },
    });

    expect(store.consumeRefreshToken({ clientId: "client-1", refreshToken: tokens.refreshToken }).clientId).toBe("client-1");
    expect(() => store.consumeRefreshToken({ clientId: "client-1", refreshToken: tokens.refreshToken })).toThrow(/Unknown refresh token/);
  });

  it("keeps the OAuth connection usable when the Homebox refresh fails transiently", async () => {
    let refreshAttempts = 0;
    mock = await startMockHomebox((req, res) => {
      if (req.method === "POST" && req.path === "/api/v1/users/login") {
        json(res, 200, { token: "Bearer oauth-homebox-token", expiresAt: "2030-01-01T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/users/refresh") {
        refreshAttempts += 1;
        json(res, refreshAttempts === 1 ? 502 : 200, refreshAttempts === 1 ? { error: "upstream unavailable" } : { token: "Bearer refreshed-token", expiresAt: "2031-01-01T00:00:00Z" });
        return;
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    started = await startServer(oauthTestConfig(mock.url));
    const origin = new URL(started.url).origin;
    const resource = started.url;
    const grant = await createOAuthGrant(origin, resource, "transient refresh test");

    const failed = await refreshGrant(origin, resource, grant.clientId, grant.refreshToken);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("5");
    await expect(failed.json()).resolves.toMatchObject({ error: "temporarily_unavailable" });
    expect(started.state.oauth.validateAccessToken(grant.accessToken, resource)?.token).toBe("Bearer oauth-homebox-token");

    const retried = await refreshGrant(origin, resource, grant.clientId, grant.refreshToken);
    expect(retried.status).toBe(200);
    const rotated = (await retried.json()) as { access_token: string; refresh_token: string };
    expect(refreshAttempts).toBe(2);
    expect(started.state.oauth.validateAccessToken(rotated.access_token, resource)?.token).toBe("Bearer refreshed-token");

    const replayed = await refreshGrant(origin, resource, grant.clientId, grant.refreshToken);
    expect(replayed.status).toBe(400);
    await expect(replayed.json()).resolves.toMatchObject({ error: "invalid_grant" });
  });

  it("revokes the grant when Homebox rejects the refreshed session", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "POST" && req.path === "/api/v1/users/login") {
        json(res, 200, { token: "Bearer oauth-homebox-token", expiresAt: "2030-01-01T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/users/refresh") {
        json(res, 401, { error: "unauthorized" });
        return;
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    started = await startServer(oauthTestConfig(mock.url));
    const origin = new URL(started.url).origin;
    const resource = started.url;
    const grant = await createOAuthGrant(origin, resource, "dead session refresh test");

    const rejected = await refreshGrant(origin, resource, grant.clientId, grant.refreshToken);
    expect(rejected.status).toBe(400);
    await expect(rejected.json()).resolves.toMatchObject({ error: "invalid_grant" });
    expect(started.state.oauth.validateAccessToken(grant.accessToken, resource)).toBeUndefined();

    const retried = await refreshGrant(origin, resource, grant.clientId, grant.refreshToken);
    expect(retried.status).toBe(400);
  });

  it("rejects concurrent rotations of the same refresh token", async () => {
    // Holds the Homebox refresh until the other rotation has its answer, so that the two always overlap.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let refreshCalls = 0;
    mock = await startMockHomebox(async (req, res) => {
      if (req.method === "POST" && req.path === "/api/v1/users/login") {
        json(res, 200, { token: "Bearer oauth-homebox-token", expiresAt: "2030-01-01T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/users/refresh") {
        refreshCalls += 1;
        // A second refresh would mean that the lock failed; release it so that the assertions report it.
        if (refreshCalls > 1) release();
        await gate;
        json(res, 200, { token: "Bearer refreshed-token", expiresAt: "2031-01-01T00:00:00Z" });
        return;
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    started = await startServer(oauthTestConfig(mock.url));
    const origin = new URL(started.url).origin;
    const resource = started.url;
    const grant = await createOAuthGrant(origin, resource, "concurrent refresh test");

    const requests = [
      refreshGrant(origin, resource, grant.clientId, grant.refreshToken),
      refreshGrant(origin, resource, grant.clientId, grant.refreshToken),
    ];
    const rejected = await Promise.race(requests);
    expect(rejected.status).toBe(400);
    await expect(rejected.json()).resolves.toMatchObject({ error: "invalid_grant", error_description: expect.stringContaining("rotation is already in progress") });
    release();

    const responses = await Promise.all(requests);
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 400]);
    expect(refreshCalls).toBe(1);
  });

  it("restores the refresh token when issuing the rotated pair fails", () => {
    const store = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600, maxRecords: 1 });
    const resource = "https://mcp.example.com/mcp";
    const session = { sessionKey: "oauth:grant-1", token: "Bearer homebox-token", createdAt: new Date().toISOString() };
    const tokens = store.issueTokens({ clientId: "client-1", resource, session });

    const rotation = store.beginRefreshTokenRotation({ clientId: "client-1", refreshToken: tokens.refreshToken });
    expect(() => store.issueTokens({ clientId: "client-1", resource, session }, { replaces: rotation.handle })).toThrow(/token capacity/);
    expect(store.consumeRefreshToken({ clientId: "client-1", refreshToken: tokens.refreshToken }).clientId).toBe("client-1");
  });

  it("expires abandoned refresh-token rotation locks", () => {
    vi.useFakeTimers();
    try {
      const store = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600 });
      const tokens = store.issueTokens({
        clientId: "client-1",
        resource: "https://mcp.example.com/mcp",
        session: { sessionKey: "oauth:grant-1", token: "Bearer homebox-token", createdAt: new Date().toISOString() },
      });

      store.beginRefreshTokenRotation({ clientId: "client-1", refreshToken: tokens.refreshToken });
      expect(() => store.beginRefreshTokenRotation({ clientId: "client-1", refreshToken: tokens.refreshToken })).toThrow(/already in progress/);
      vi.setSystemTime(new Date(Date.now() + 61_000));
      expect(store.beginRefreshTokenRotation({ clientId: "client-1", refreshToken: tokens.refreshToken }).record.clientId).toBe("client-1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds dynamic OAuth client registration metadata and storage", () => {
    const store = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600, maxClients: 1 });
    const redirects = Array.from({ length: 11 }, (_, index) => `https://client.example.com/callback/${index}`);
    expect(() => store.registerClient({ redirect_uris: redirects })).toThrow(/at most 10/);
    expect(() => store.registerClient({ redirect_uris: [`https://client.example.com/${"x".repeat(2_048)}`] })).toThrow(/at most 2048/);
    expect(() => store.registerClient({ client_name: "x".repeat(201), redirect_uris: ["https://client.example.com/callback"] })).toThrow(/at most 200/);
    expect(() => store.registerClient({ client_name: "bad\0name", redirect_uris: ["https://client.example.com/callback"] })).toThrow(/control characters/);
    expect(() => store.registerClient({ redirect_uris: ["custom://localhost/callback"] })).toThrow(/HTTPS unless localhost/);
    expect(() => store.registerClient({ redirect_uris: ["https://client.example.com/callback#fragment"] })).toThrow(/fragment/);

    const first = store.registerClient({ client_name: "first", redirect_uris: ["https://client.example.com/callback"] });
    expect(store.registerClient({ client_name: "first", redirect_uris: ["https://client.example.com/callback"] }).client_id).toBe(first.client_id);
    store.issueTokens({ clientId: first.client_id, resource: "https://mcp.example.com/mcp", session: { sessionKey: "oauth:first", token: "Bearer token", createdAt: new Date().toISOString() } });
    expect(() => store.registerClient({ client_name: "second", redirect_uris: ["https://client.example.com/other"] })).toThrow(/capacity \(1\).*reuse/);

    const boundedTokens = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600, maxRecords: 1 });
    boundedTokens.issueTokens({ clientId: "client-1", resource: "https://mcp.example.com/mcp", session: { sessionKey: "oauth:one", token: "Bearer one", createdAt: new Date().toISOString() } });
    expect(() => boundedTokens.issueTokens({ clientId: "client-2", resource: "https://mcp.example.com/mcp", session: { sessionKey: "oauth:two", token: "Bearer two", createdAt: new Date().toISOString() } })).toThrow(/token capacity/);

    const accountGrants = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600 });
    const accountSession = { sessionKey: "oauth:account", token: "Bearer account", username: "user@example.com", createdAt: new Date().toISOString() };
    for (let index = 0; index < 32; index += 1) {
      accountGrants.createAuthorizationCode({ clientId: `client-${index}`, redirectUri: "https://client.example.com/callback", codeChallenge: "challenge", codeChallengeMethod: "S256", resource: "https://mcp.example.com/mcp", session: accountSession });
    }
    expect(() => accountGrants.createAuthorizationCode({ clientId: "client-33", redirectUri: "https://client.example.com/callback", codeChallenge: "challenge", codeChallengeMethod: "S256", resource: "https://mcp.example.com/mcp", session: accountSession })).toThrow(/grant capacity.*Homebox account/);
  });

  it("migrates persisted client-wide OAuth principals to grant-unique principals", () => {
    tempDir = mkdtempSync(join(tmpdir(), "homebox-mcp-oauth-principal-"));
    const storagePath = join(tempDir, "oauth-store.json");
    const resource = "https://mcp.example.com/mcp";
    const expiresAt = Date.now() + 60_000;
    const session = { sessionKey: "oauth:client-1", token: "Bearer homebox-token", username: "user@example.com", createdAt: "2026-01-01T00:00:00.000Z" };
    const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
    writeFileSync(storagePath, JSON.stringify({
      version: 1,
      clients: [{ client_id: "client-1", client_id_issued_at: Math.floor(Date.now() / 1_000), redirect_uris: ["https://client.example.com/callback"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }],
      authorizationCodes: [],
      accessTokens: [{ key: hash("access-token"), value: { clientId: "client-1", resource, session, expiresAt } }],
      refreshTokens: [{ key: hash("refresh-token"), value: { clientId: "client-1", resource, session, expiresAt } }],
    }));

    const store = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600, storagePath });
    const migratedAccess = store.validateAccessToken("access-token", resource);
    const migratedRefresh = store.consumeRefreshToken({ clientId: "client-1", refreshToken: "refresh-token" });

    expect(migratedAccess?.sessionKey).toMatch(/^oauth:/);
    expect(migratedAccess?.sessionKey).not.toBe("oauth:client-1");
    expect(migratedRefresh.session.sessionKey).toBe(migratedAccess?.sessionKey);
  });

  it("does not rewrite persisted OAuth state for an unknown authorization code", () => {
    tempDir = mkdtempSync(join(tmpdir(), "homebox-mcp-oauth-code-"));
    const storagePath = join(tempDir, "oauth-store.json");
    const store = new OAuthStore({ authCodeTtlSeconds: 300, accessTokenTtlSeconds: 3600, refreshTokenTtlSeconds: 3600, storagePath });
    store.registerClient({ redirect_uris: ["https://client.example.com/callback"] });
    const fixedTime = new Date("2001-01-01T00:00:00.000Z");
    utimesSync(storagePath, fixedTime, fixedTime);
    const before = statSync(storagePath).mtimeMs;

    expect(() => store.exchangeAuthorizationCode({ code: "code_unknown" })).toThrow(/Unknown authorization code/);
    expect(statSync(storagePath).mtimeMs).toBe(before);
  });

  it("persists OAuth clients and tokens across restarts", async () => {
    mock = await startMockHomebox((req, res) => {
      if (req.method === "POST" && req.path === "/api/v1/users/login") {
        json(res, 200, { token: "Bearer persisted-homebox-token", expiresAt: "2030-01-01T00:00:00Z" });
        return;
      }
      if (req.method === "GET" && req.path === "/api/v1/entities") {
        expect(req.headers.authorization).toBe("Bearer persisted-homebox-token");
        json(res, 200, { page: 1, pageSize: 1, total: 1, items: [{ id: "entity-persisted", name: "Persisted OAuth Drill" }] });
        return;
      }
      json(res, 404, { error: `${req.method} ${req.path}` });
    });
    tempDir = mkdtempSync(join(tmpdir(), "homebox-mcp-oauth-"));
    const config = oauthTestConfig(mock.url);
    config.dataDir = tempDir;
    const resource = "http://homebox-mcp.test/mcp";
    config.oauth = { ...config.oauth!, publicUrl: resource };
    started = await startServer(config);
    const origin = new URL(started.url).origin;
    const redirectUri = "http://127.0.0.1/callback";

    const registration = await fetch(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT persisted test", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    });
    const registered = (await registration.json()) as { client_id: string };
    const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012345678901234567890123456789";
    const challenge = createHash("sha256").update(verifier).digest("base64url");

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
        action: "allow",
        username: "user@example.com",
        password: "secret",
      }),
    });
    const callback = new URL(authorize.headers.get("location") ?? "");

    const tokenResponse = await fetch(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code: callback.searchParams.get("code") ?? "",
        code_verifier: verifier,
        resource,
      }),
    });
    const tokens = (await tokenResponse.json()) as { access_token: string };

    await started.close();
    started = await startServer(config);
    const client = new Client({ name: "homebox-mcp-persisted-oauth-test", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    });
    await client.connect(transport);

    const items = await client.callTool({ name: "homebox_list_items", arguments: { pageSize: 1 } });
    expect(items.structuredContent).toMatchObject({ total: 1 });

    await client.close();
  });
});

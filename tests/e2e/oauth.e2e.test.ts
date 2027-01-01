import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startServer, type StartedServer } from "../../src/server.js";
import { e2eEnabled, testAccess, type TestAccess } from "../support/e2e-access.js";
import { createOAuthGrant, oauthTestConfig, refreshGrant, registerOAuthClient, submitConsent, type OAuthGrant } from "../support/oauth.js";

describe.skipIf(!e2eEnabled)("real Homebox OAuth E2E", () => {
  let started: StartedServer;
  let access: TestAccess;
  let origin: string;

  beforeAll(async () => {
    access = await testAccess();
    started = await startServer({ ...oauthTestConfig(access.url), timeoutMs: 30_000 });
    origin = new URL(started.url).origin;
  });

  afterAll(async () => {
    await started?.close();
  });

  it("does not authorize a password that Homebox rejects", async () => {
    const clientId = await registerOAuthClient(origin, "homebox-mcp-e2e");

    const decision = await submitConsent(origin, started.url, clientId, { username: access.login, password: randomUUID() });

    expect(decision.status).toBe(401);
    expect(decision.headers.get("location")).toBeNull();
    expect(await decision.text()).toContain("Homebox login failed");
  });

  it("sends the browser back with a code and the state", async () => {
    const clientId = await registerOAuthClient(origin, "homebox-mcp-e2e");
    const state = randomUUID();

    const decision = await submitConsent(origin, started.url, clientId, { ...credentials(), state });

    expect(decision.status).toBe(302);
    const redirect = new URL(decision.headers.get("location") ?? "");
    expect(redirect.searchParams.get("state")).toBe(state);
    expect(redirect.searchParams.get("code")).toEqual(expect.any(String));
  });

  it("issues a token that reads from Homebox", async () => {
    const grant = await grantAccess();

    const collections = await listCollections(grant.accessToken);

    expect(collections.isError).not.toBe(true);
    expect(collections.structuredContent).toMatchObject({ data: [expect.objectContaining({ id: expect.any(String) })] });
  });

  it("renews the connection with the Homebox session and revokes it", async () => {
    const grant = await grantAccess();

    const refresh = await refreshGrant(origin, started.url, grant.clientId, grant.refreshToken);
    expect(refresh.status).toBe(200);
    const renewed = (await refresh.json()) as { access_token: string; refresh_token: string };
    expect((await listCollections(renewed.access_token)).isError).not.toBe(true);
    expect((await refreshGrant(origin, started.url, grant.clientId, grant.refreshToken)).status).toBe(400);

    const revoked = await fetch(`${origin}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: renewed.refresh_token, client_id: grant.clientId }),
    });
    expect(revoked.status).toBe(200);
    await expect(listCollections(renewed.access_token)).rejects.toThrow(/Invalid or expired OAuth access token/);
  });

  function credentials(): Record<string, string> {
    return { username: access.login, password: access.password, stayLoggedIn: "true" };
  }

  function grantAccess(): Promise<OAuthGrant> {
    return createOAuthGrant(origin, started.url, "homebox-mcp-e2e", credentials());
  }

  async function listCollections(accessToken: string): Promise<CallToolResult> {
    const client = new Client({ name: "homebox-mcp-oauth-e2e", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    try {
      await client.connect(transport);
      return (await client.callTool({ name: "homebox_list_collections", arguments: {} })) as CallToolResult;
    } finally {
      await client.close();
    }
  }
});

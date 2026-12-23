import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";

interface TestAccess {
  url: string;
  login: string;
  password: string;
}

const shouldRun = process.env.HOMEBOX_E2E === "1";
const accessFile = process.env.HOMEBOX_TEST_ACCESS_FILE ?? "C:\\__program\\HomeboxAiHelper\\.test-access";

describe.skipIf(!shouldRun)("real Homebox OAuth E2E", () => {
  let started: StartedServer | undefined;
  let client: Client | undefined;

  afterAll(async () => {
    await client?.close();
    await started?.close();
  });

  it("authorizes through the consent screen and calls a tool with the issued token", async () => {
    if (!existsSync(accessFile)) throw new Error(`Missing HOMEBOX_TEST_ACCESS_FILE: ${accessFile}`);
    const access = parseTestAccess(accessFile);
    const port = await freePort();
    const resource = `http://127.0.0.1:${port}/mcp`;
    started = await startServer(oauthTestConfig(access.url, port, resource));
    const origin = new URL(started.url).origin;
    const redirectUri = "http://127.0.0.1:53682/callback";

    const registration = await fetch(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "homebox-mcp-e2e",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registration.status).toBe(201);
    const clientId = String(((await registration.json()) as { client_id?: string }).client_id);
    expect(clientId).not.toBe("undefined");

    const verifier = `${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}`;
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomUUID();
    const authorizeParams = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: started.url,
      scope: "homebox",
      state,
    };

    const consent = await fetch(`${origin}/oauth/authorize?${new URLSearchParams(authorizeParams)}`);
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("Authorize");

    const decision = await fetch(`${origin}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      redirect: "manual",
      body: new URLSearchParams({
        ...authorizeParams,
        username: access.login,
        password: access.password,
        stayLoggedIn: "true",
        action: "allow",
      }),
    });
    expect(decision.status).toBe(302);
    const redirect = new URL(decision.headers.get("location") ?? "");
    expect(redirect.searchParams.get("state")).toBe(state);
    const code = redirect.searchParams.get("code");
    expect(code).toBeTruthy();

    const tokenResponse = await fetch(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code as string,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: started.url,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const accessToken = String(((await tokenResponse.json()) as { access_token?: string }).access_token);
    expect(accessToken).not.toBe("undefined");

    client = new Client({ name: "homebox-mcp-oauth-e2e", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    await client.connect(transport);
    const status = await client.callTool({ name: "homebox_status", arguments: {} });
    expect(status.isError).not.toBe(true);
  });
});

function parseTestAccess(path: string): TestAccess {
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^(url|login|password):\s*(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2];
  }
  if (!values.url || !values.login || !values.password) throw new Error(`Invalid access file: ${path}`);
  return { url: values.url, login: values.login, password: values.password };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

function oauthTestConfig(homeboxBaseUrl: string, port: number, publicUrl: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port,
    mcpPath: "/mcp",
    timeoutMs: 30_000,
    maxUploadBytes: 10 * 1024 * 1024,
    maxDownloadBytes: 10 * 1024 * 1024,
    oauth: {
      enabled: true,
      publicUrl,
      authCodeTtlSeconds: 300,
      accessTokenTtlSeconds: 3_600,
      refreshTokenTtlSeconds: 86_400,
      allowInsecureHttp: true,
    },
  };
}

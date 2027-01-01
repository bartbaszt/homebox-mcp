import { createHash } from "node:crypto";
import type { AppConfig, OAuthConfig } from "../../src/config.js";

export const PKCE_VERIFIER = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ012345678901234567890123456789";
const REDIRECT_URI = "http://127.0.0.1/callback";

export interface OAuthGrant {
  clientId: string;
  accessToken: string;
  refreshToken: string;
}

export async function registerOAuthClient(origin: string, clientName: string): Promise<string> {
  const registration = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" }),
  });
  return ((await registration.json()) as { client_id: string }).client_id;
}

/** Submits the consent form as a browser does. `fields` adds or replaces form fields. */
export function submitConsent(origin: string, resource: string, clientId: string, fields: Record<string, string> = {}): Promise<Response> {
  return fetch(`${origin}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: createHash("sha256").update(PKCE_VERIFIER).digest("base64url"),
      code_challenge_method: "S256",
      resource,
      action: "allow",
      username: "user@example.com",
      password: "secret",
      ...fields,
    }),
  });
}

export async function createOAuthGrant(origin: string, resource: string, clientName: string, consentFields: Record<string, string> = {}): Promise<OAuthGrant> {
  const clientId = await registerOAuthClient(origin, clientName);
  const authorize = await submitConsent(origin, resource, clientId, consentFields);
  const callback = new URL(authorize.headers.get("location") ?? "");

  const tokenResponse = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code: callback.searchParams.get("code") ?? "",
      code_verifier: PKCE_VERIFIER,
      resource,
    }),
  });
  const tokens = (await tokenResponse.json()) as { access_token: string; refresh_token: string };
  return { clientId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

export function refreshGrant(origin: string, resource: string, clientId: string, refreshToken: string): Promise<Response> {
  return fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, resource }),
  });
}

export function testConfig(homeboxBaseUrl: string, apiToken?: string): AppConfig {
  return {
    homeboxBaseUrl,
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    apiToken,
    toolProfile: "full",
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

export function oauthTestConfig(homeboxBaseUrl: string): AppConfig & { oauth: OAuthConfig } {
  return {
    ...testConfig(homeboxBaseUrl),
    oauth: {
      enabled: true,
      authCodeTtlSeconds: 300,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 30 * 24 * 60 * 60,
      allowInsecureHttp: true,
    },
  };
}

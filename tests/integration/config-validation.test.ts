import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadConfig, validateConfigSecurity, type AppConfig } from "../../src/config.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { oauthTestConfig, testConfig } from "../support/oauth.js";

let started: StartedServer | undefined;
let tempDir: string | undefined;

afterEach(async () => {
  await started?.close();
  started = undefined;
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe("configuration safety", () => {
  it("refuses unsafe unauthenticated public listener config", () => {
    expect(() => loadConfig({ HOMEBOX_BASE_URL: "http://homebox.local", HOMEBOX_MCP_HOST: "0.0.0.0" })).toThrow(/Refusing to listen/);
    expect(() => loadConfig({ HOMEBOX_BASE_URL: "http://homebox.local", HOMEBOX_MCP_API_TOKEN: "change-me" })).toThrow(/placeholder/);
    expect(loadConfig({ HOMEBOX_BASE_URL: "http://homebox.local" }).host).toBe("127.0.0.1");
  });

  it("refuses unsafe direct runtime config", async () => {
    await expect(startServer({ ...testConfig("http://127.0.0.1:1"), host: "0.0.0.0" })).rejects.toThrow(/Refusing to listen/);
  });

  it("requires HTTPS OAuth public and issuer URLs in loaded and direct config", async () => {
    const oauthEnv = { HOMEBOX_BASE_URL: "http://homebox.local", HOMEBOX_MCP_OAUTH_ENABLED: "true" };
    expect(() => loadConfig({ ...oauthEnv, HOMEBOX_MCP_PUBLIC_URL: "http://mcp.example.com/mcp" })).toThrow(/HOMEBOX_MCP_PUBLIC_URL.*HTTPS/);
    expect(() => loadConfig({ ...oauthEnv, HOMEBOX_MCP_OAUTH_ISSUER: "http://mcp.example.com" })).toThrow(/HOMEBOX_MCP_OAUTH_ISSUER.*HTTPS/);
    expect(
      loadConfig({
        ...oauthEnv,
        HOMEBOX_MCP_PUBLIC_URL: "http://mcp.example.com/mcp",
        HOMEBOX_MCP_OAUTH_ISSUER: "http://mcp.example.com",
        HOMEBOX_MCP_OAUTH_ALLOW_INSECURE_HTTP: "true",
      }).oauth?.allowInsecureHttp,
    ).toBe(true);

    await expect(
      startServer({
        ...oauthTestConfig("http://127.0.0.1:1"),
        oauth: { ...oauthTestConfig("http://127.0.0.1:1").oauth!, publicUrl: "http://mcp.example.com/mcp", allowInsecureHttp: false },
      }),
    ).rejects.toThrow(/HOMEBOX_MCP_PUBLIC_URL.*HTTPS/);
    await expect(
      startServer({
        ...oauthTestConfig("http://127.0.0.1:1"),
        oauth: {
          ...oauthTestConfig("http://127.0.0.1:1").oauth!,
          publicUrl: "https://mcp.example.com/mcp",
          issuer: "http://mcp.example.com",
          allowInsecureHttp: false,
        },
      }),
    ).rejects.toThrow(/HOMEBOX_MCP_OAUTH_ISSUER.*HTTPS/);
  });

  it("requires a stable OAuth resource identifier", async () => {
    const oauthEnv = { HOMEBOX_BASE_URL: "http://homebox.local", HOMEBOX_MCP_OAUTH_ENABLED: "true", HOMEBOX_MCP_OAUTH_ALLOW_INSECURE_HTTP: "true" };
    expect(() => loadConfig({ ...oauthEnv, HOMEBOX_MCP_HOST: "0.0.0.0" })).toThrow(/HOMEBOX_MCP_PUBLIC_URL is required/);
    expect(() => loadConfig({ ...oauthEnv, HOMEBOX_MCP_TRUST_PROXY: "127.0.0.1" })).toThrow(/HOMEBOX_MCP_PUBLIC_URL is required/);
    expect(loadConfig(oauthEnv).oauth?.publicUrl).toBeUndefined();

    expect(() => loadConfig({ ...oauthEnv, HOMEBOX_MCP_PUBLIC_URL: "http://mcp.example.com" })).toThrow(/path must match HOMEBOX_MCP_PATH \(\/mcp\)/);
    expect(() => loadConfig({ ...oauthEnv, HOMEBOX_MCP_PUBLIC_URL: "http://mcp.example.com/mcp", HOMEBOX_MCP_PATH: "/custom" })).toThrow(/path must match HOMEBOX_MCP_PATH \(\/custom\)/);
    expect(loadConfig({ ...oauthEnv, HOMEBOX_MCP_PUBLIC_URL: "http://mcp.example.com/custom/", HOMEBOX_MCP_PATH: "/custom" }).oauth?.publicUrl).toBe("http://mcp.example.com/custom");

    const directHttps: AppConfig = { ...oauthTestConfig("http://127.0.0.1:1"), host: "0.0.0.0", tlsKeyPath: "/tmp/key.pem", tlsCertPath: "/tmp/cert.pem" };
    expect(() => validateConfigSecurity(directHttps)).toThrow(/HOMEBOX_MCP_PUBLIC_URL is required/);
    await expect(startServer({ ...oauthTestConfig("http://127.0.0.1:1"), host: "0.0.0.0" })).rejects.toThrow(/HOMEBOX_MCP_PUBLIC_URL is required/);
  });

  it("restricts local file roots from sensitive paths and filesystem roots", () => {
    const root = mkdtempSync(join(tmpdir(), "homebox-mcp-files-"));
    tempDir = root;
    const baseEnv = { HOMEBOX_BASE_URL: "http://homebox.local" };
    expect(() => loadConfig({ ...baseEnv, HOMEBOX_MCP_LOCAL_FILE_ROOT: parse(root).root })).toThrow(/filesystem root/);
    expect(() =>
      loadConfig({
        ...baseEnv,
        HOMEBOX_MCP_LOCAL_FILE_ROOT: root,
        HOMEBOX_MCP_DATA_DIR: join(root, "private", "data"),
      }),
    ).toThrow(/HOMEBOX_MCP_DATA_DIR/);
    mkdirSync(join(tempDir, "files"));
    expect(
      loadConfig({
        ...baseEnv,
        HOMEBOX_MCP_LOCAL_FILE_ROOT: join(tempDir, "files"),
        HOMEBOX_MCP_DATA_DIR: join(tempDir, "private"),
      }).localFileRoot,
    ).toBe(join(tempDir, "files"));
  });

  it("validates browser origin allowlists", () => {
    const base = { HOMEBOX_BASE_URL: "http://homebox.local", HOMEBOX_MCP_API_TOKEN: "token-value" };
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_ALLOWED_ORIGINS: "*" })).toThrow(/exact origins/);
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_ALLOWED_ORIGINS: "https://app.example.com/path" })).toThrow(/without credentials, path/);
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_ALLOWED_ORIGINS: "not-a-url" })).toThrow(/absolute origin/);
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_ALLOWED_ORIGINS: "ws://app.example.com" })).toThrow(/HTTP or HTTPS/);
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_ALLOWED_ORIGINS: Array.from({ length: 17 }, (_, index) => `https://a${index}.example.com`).join(",") })).toThrow(/at most 16/);
    expect(() => loadConfig({ HOMEBOX_BASE_URL: "http://homebox.local", HOMEBOX_MCP_ALLOWED_ORIGINS: "https://app.example.com" })).toThrow(/requires HOMEBOX_MCP_API_TOKEN/);
    expect(loadConfig({ ...base, HOMEBOX_MCP_ALLOWED_ORIGINS: "https://app.example.com:443, https://app.example.com" }).allowedOrigins).toEqual(["https://app.example.com"]);
  });

  it("validates the redirect allowlist configuration", () => {
    expect(
      loadConfig({
        HOMEBOX_BASE_URL: "http://homebox.local",
        HOMEBOX_MCP_OAUTH_ENABLED: "true",
        HOMEBOX_MCP_PUBLIC_URL: "https://mcp.example.com/mcp",
        HOMEBOX_MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS: "https://chat.example.com, https://chat.example.com , http://127.0.0.1",
      }).oauth?.allowedRedirectOrigins,
    ).toEqual(["https://chat.example.com", "http://127.0.0.1"]);
    expect(() =>
      loadConfig({ HOMEBOX_BASE_URL: "http://homebox.local", HOMEBOX_MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS: "https://chat.example.com" }),
    ).toThrow(/requires HOMEBOX_MCP_OAUTH_ENABLED/);
    expect(() =>
      loadConfig({
        HOMEBOX_BASE_URL: "http://homebox.local",
        HOMEBOX_MCP_OAUTH_ENABLED: "true",
        HOMEBOX_MCP_PUBLIC_URL: "https://mcp.example.com/mcp",
        HOMEBOX_MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS: "*",
      }),
    ).toThrow(/HOMEBOX_MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS/);
    expect(() =>
      loadConfig({
        HOMEBOX_BASE_URL: "http://homebox.local",
        HOMEBOX_MCP_OAUTH_ENABLED: "true",
        HOMEBOX_MCP_PUBLIC_URL: "https://mcp.example.com/mcp",
        HOMEBOX_MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS: "https://chat.example.com/callback",
      }),
    ).toThrow(/without credentials, path, query or fragment/);
  });

  it("rejects when the configured listen address is already in use", async () => {
    started = await startServer(testConfig("http://127.0.0.1:1"));
    const port = Number(new URL(started.url).port);
    await expect(startServer({ ...testConfig("http://127.0.0.1:1"), port })).rejects.toHaveProperty("code", "EADDRINUSE");
  });

  it("requires HTTPS public URL or explicit insecure override for OAuth startup", async () => {
    await expect(
      startServer({
        ...testConfig("http://127.0.0.1:1"),
        oauth: {
          enabled: true,
          authCodeTtlSeconds: 300,
          accessTokenTtlSeconds: 3600,
          refreshTokenTtlSeconds: 30 * 24 * 60 * 60,
          allowInsecureHttp: false,
        },
      }),
    ).rejects.toThrow(/HOMEBOX_MCP_PUBLIC_URL/);
  });
});

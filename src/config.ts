// homebox-mcp
// Copyright (C) 2026 Bartłomiej Basztura
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";

import { HomeboxMcpError } from "./errors.js";
import { type ToolProfile, type ToolSelectionOptions, parseToolProfile, validateToolSelection } from "./tool-catalog.js";

export type TransportKind = "http" | "stdio";
export type ResultMode = "structured" | "compatible";

export interface AppConfig {
  homeboxBaseUrl: string;
  /** MCP transport. Defaults to Streamable HTTP; stdio is selected with --stdio or HOMEBOX_MCP_TRANSPORT=stdio. */
  transport?: TransportKind;
  /** Optional Homebox token used as the default stdio session, so local harnesses need no login round-trip. */
  homeboxToken?: string;
  /** Optional display name for the HOMEBOX_TOKEN session. */
  homeboxUsername?: string;
  host: string;
  port: number;
  mcpPath: string;
  apiToken?: string;
  trustProxy?: string[];
  allowedOrigins?: string[];
  oauth?: OAuthConfig;
  tlsKeyPath?: string;
  tlsCertPath?: string;
  dataDir?: string;
  localFileRoot?: string;
  readOnly?: boolean;
  /** Allows saveTo/saveDirectory downloads to write beneath HOMEBOX_MCP_LOCAL_FILE_ROOT. Defaults to !readOnly. */
  allowLocalWrites?: boolean;
  /** Allows photo URL downloads and Homebox changes that can set a notifier URL. Defaults to true. */
  allowExternalUrls?: boolean;
  /** Allows tools and requests that delete Homebox data. Defaults to true. */
  allowDestructive?: boolean;
  /** Maximum decoded HEIC pixel count. Defaults to 40 megapixels. */
  maxImagePixels?: number;
  /** Maximum concurrent HEIC conversions. Defaults to 1. */
  heicConcurrency?: number;
  /** HEIC conversion timeout in milliseconds. Defaults to 30000. */
  heicTimeoutMs?: number;
  /** Pre-auth per-IP requests per minute for MCP routes. Defaults to 300. */
  ipRateLimitPerMinute?: number;
  /** Post-auth per-principal requests per minute for MCP routes. Defaults to 1200. */
  principalRateLimitPerMinute?: number;
  /** Tool result rendering. `compatible` duplicates structured data as JSON text. Defaults to structured. */
  resultMode?: ResultMode;
  /** Set of tools exposed over MCP. Defaults to standard. */
  toolProfile?: ToolProfile;
  /** Tool names or `group:<name>` added to the profile. */
  toolsInclude?: string[];
  /** Tool names or `group:<name>` removed from the profile. */
  toolsExclude?: string[];
  timeoutMs: number;
  maxUploadBytes: number;
  maxDownloadBytes: number;
}

export interface OAuthConfig {
  enabled: boolean;
  publicUrl?: string;
  issuer?: string;
  authCodeTtlSeconds: number;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  allowInsecureHttp: boolean;
  /** Optional allowlist of OAuth client redirect origins. Unset keeps dynamic registration open. */
  allowedRedirectOrigins?: string[];
}

export interface TlsConfig {
  key: Buffer;
  cert: Buffer;
}

function readInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (!raw) return fallback;
  const value = raw.trim();
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > Math.floor(Number.MAX_SAFE_INTEGER / 1_000)) {
    throw new HomeboxMcpError("config", `${key} must be a positive integer`);
  }
  return parsed;
}

function readBool(env: NodeJS.ProcessEnv, key: string, fallback = false): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  // A typo must not silently switch off a safeguard such as read-only mode.
  throw new HomeboxMcpError("config", `${key} must be true or false (1/0, yes/no and on/off also work)`);
}

function readResultMode(env: NodeJS.ProcessEnv): ResultMode {
  const value = env.HOMEBOX_MCP_RESULT_MODE?.trim().toLowerCase();
  if (!value || value === "structured") return "structured";
  if (value === "compatible") return "compatible";
  throw new HomeboxMcpError("config", "HOMEBOX_MCP_RESULT_MODE must be 'structured' or 'compatible'");
}

function readList(env: NodeJS.ProcessEnv, key: string): string[] | undefined {
  const values = (env[key] ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  return values.length > 0 ? values : undefined;
}

/** Settings that decide which tools a connection sees. */
export function toolSelection(config: AppConfig): ToolSelectionOptions {
  return {
    profile: config.toolProfile,
    include: config.toolsInclude,
    exclude: config.toolsExclude,
    readOnly: config.readOnly,
    allowDestructive: config.allowDestructive,
    allowExternalUrls: config.allowExternalUrls,
  };
}

function readTransport(env: NodeJS.ProcessEnv): TransportKind {
  const raw = env.HOMEBOX_MCP_TRANSPORT?.trim().toLowerCase();
  if (!raw || raw === "http" || raw === "streamable-http") return "http";
  if (raw === "stdio") return "stdio";
  throw new HomeboxMcpError("config", "HOMEBOX_MCP_TRANSPORT must be 'http' or 'stdio'");
}

function readTrustProxy(env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = env.HOMEBOX_MCP_TRUST_PROXY?.trim();
  if (!raw || ["0", "false", "no", "off"].includes(raw.toLowerCase())) return undefined;
  if (["1", "true", "yes", "on"].includes(raw.toLowerCase())) return ["loopback"];
  const proxies = raw.split(",").map((value) => value.trim()).filter(Boolean);
  if (proxies.length === 0 || proxies.length > 16) throw new HomeboxMcpError("config", "HOMEBOX_MCP_TRUST_PROXY must list at most 16 trusted proxy addresses or CIDRs");
  return proxies;
}

const MAX_ALLOWED_ORIGINS = 16;

/**
 * Browser MCP clients need CORS, but a wildcard would expose the server to any web page,
 * including the loopback deployments that run without MCP auth. Only exact origins are accepted.
 */
function readAllowedOrigins(env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = env.HOMEBOX_MCP_ALLOWED_ORIGINS?.trim();
  if (!raw) return undefined;
  const origins = raw.split(",").map((value) => value.trim()).filter(Boolean);
  if (origins.length === 0) return undefined;
  if (origins.length > MAX_ALLOWED_ORIGINS) {
    throw new HomeboxMcpError("config", `HOMEBOX_MCP_ALLOWED_ORIGINS must list at most ${MAX_ALLOWED_ORIGINS} origins`);
  }
  return [...new Set(origins.map((origin) => normalizeOrigin(origin)))];
}

export function normalizeOrigin(raw: string, key = "HOMEBOX_MCP_ALLOWED_ORIGINS"): string {
  if (raw === "*") {
    throw new HomeboxMcpError("config", `${key} must list exact origins; '*' is not supported because it would expose the MCP endpoint to any web page`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HomeboxMcpError("config", `${key} entry '${raw}' must be an absolute origin such as https://app.example.com`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new HomeboxMcpError("config", `${key} entry '${raw}' must use HTTP or HTTPS`);
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "" && url.pathname !== "/")) {
    throw new HomeboxMcpError("config", `${key} entry '${raw}' must be an origin without credentials, path, query or fragment`);
  }
  return url.origin;
}

const REDIRECT_ORIGINS_KEY = "HOMEBOX_MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS";
const MAX_ALLOWED_REDIRECT_ORIGINS = 16;

/**
 * Optional hard limit on which OAuth clients can receive an authorization code.
 *
 * Dynamic client registration is open by default so browser connectors work without operator
 * setup. Restricting the redirect origins is the strongest available defence against consent
 * phishing on a self-hosted deployment, so it stays available as opt-in configuration.
 */
function readAllowedRedirectOrigins(env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = env[REDIRECT_ORIGINS_KEY]?.trim();
  if (!raw) return undefined;
  const origins = raw.split(",").map((value) => value.trim()).filter(Boolean);
  if (origins.length === 0) return undefined;
  if (origins.length > MAX_ALLOWED_REDIRECT_ORIGINS) {
    throw new HomeboxMcpError("config", `${REDIRECT_ORIGINS_KEY} must list at most ${MAX_ALLOWED_REDIRECT_ORIGINS} origins`);
  }
  return [...new Set(origins.map((origin) => normalizeOrigin(origin, REDIRECT_ORIGINS_KEY)))];
}

function normalizeOptionalUrl(raw: string | undefined, key: string): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const withScheme = value.startsWith("http://") || value.startsWith("https://") ? value : `https://${value}`;
  try {
    const url = new URL(withScheme);
    if (url.username || url.password) throw new Error("URL credentials are not allowed");
    url.hash = "";
    url.search = "";
    return url.toString().replace(/\/+$/, "");
  } catch (error) {
    throw new HomeboxMcpError("config", `Invalid ${key}: ${(error as Error).message}`);
  }
}

export function normalizeHomeboxUrl(raw: string): string {
  let url = raw.trim().replace(/\/+$/, "");
  if (!url) throw new HomeboxMcpError("config", "HOMEBOX_BASE_URL is required");
  if (!url.startsWith("http://") && !url.startsWith("https://")) url = `https://${url}`;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) throw new Error("URL credentials are not allowed");
    parsed.search = "";
    parsed.hash = "";
    // The client adds /api/v1 itself, so a pasted API address must not add it twice.
    parsed.pathname = parsed.pathname.replace(/(?:\/api(?:\/v1)?|\/)+$/, "");
    return parsed.toString().replace(/\/+$/, "");
  } catch (error) {
    throw new HomeboxMcpError("config", `Invalid Homebox URL: ${(error as Error).message}`);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, options: { transport?: TransportKind } = {}): AppConfig {
  const transport = options.transport ?? readTransport(env);
  const homeboxBaseUrl = normalizeHomeboxUrl(env.HOMEBOX_BASE_URL ?? env.HOMEBOX_URL ?? "");
  const mcpPath = env.HOMEBOX_MCP_PATH?.trim() || "/mcp";
  if (!mcpPath.startsWith("/")) throw new HomeboxMcpError("config", "HOMEBOX_MCP_PATH must start with '/'");
  const oauth: OAuthConfig = {
    enabled: readBool(env, "HOMEBOX_MCP_OAUTH_ENABLED"),
    publicUrl: normalizeOptionalUrl(env.HOMEBOX_MCP_PUBLIC_URL ?? env.HOMEBOX_MCP_OAUTH_PUBLIC_URL, "HOMEBOX_MCP_PUBLIC_URL"),
    issuer: normalizeOptionalUrl(env.HOMEBOX_MCP_OAUTH_ISSUER, "HOMEBOX_MCP_OAUTH_ISSUER"),
    authCodeTtlSeconds: readInt(env, "HOMEBOX_MCP_OAUTH_AUTH_CODE_TTL_SECONDS", 300),
    accessTokenTtlSeconds: readInt(env, "HOMEBOX_MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS", 3600),
    refreshTokenTtlSeconds: readInt(env, "HOMEBOX_MCP_OAUTH_REFRESH_TOKEN_TTL_SECONDS", 30 * 24 * 60 * 60),
    allowInsecureHttp: readBool(env, "HOMEBOX_MCP_OAUTH_ALLOW_INSECURE_HTTP"),
    allowedRedirectOrigins: readAllowedRedirectOrigins(env),
  };
  if (transport === "stdio") {
    if (oauth.enabled) {
      throw new HomeboxMcpError("config", "HOMEBOX_MCP_OAUTH_ENABLED is not supported with the stdio transport; use the HTTP transport for OAuth");
    }
  } else {
    validateOAuthUrls(oauth);
  }

  const apiToken = env.HOMEBOX_MCP_API_TOKEN?.trim() || undefined;
  const host = env.HOMEBOX_MCP_HOST?.trim() || "127.0.0.1";
  const readOnly = readBool(env, "HOMEBOX_MCP_READ_ONLY");
  const maxImagePixels = readInt(env, "HOMEBOX_MCP_MAX_IMAGE_PIXELS", 40_000_000);
  const heicConcurrency = readInt(env, "HOMEBOX_MCP_HEIC_CONCURRENCY", 1);
  const heicTimeoutMs = readInt(env, "HOMEBOX_MCP_HEIC_TIMEOUT_MS", 30_000);
  const ipRateLimitPerMinute = readInt(env, "HOMEBOX_MCP_IP_RATE_LIMIT_PER_MINUTE", 300);
  const principalRateLimitPerMinute = readInt(env, "HOMEBOX_MCP_PRINCIPAL_RATE_LIMIT_PER_MINUTE", 1_200);
  const resultMode = readResultMode(env);
  if (heicConcurrency > 4) throw new HomeboxMcpError("config", "HOMEBOX_MCP_HEIC_CONCURRENCY must be between 1 and 4");
  const config: AppConfig = {
    homeboxBaseUrl,
    transport,
    homeboxToken: transport === "stdio" ? env.HOMEBOX_TOKEN?.trim() || undefined : undefined,
    homeboxUsername: transport === "stdio" ? env.HOMEBOX_USERNAME?.trim() || undefined : undefined,
    host,
    port: readInt(env, "HOMEBOX_MCP_PORT", 3000),
    mcpPath,
    apiToken,
    trustProxy: readTrustProxy(env),
    allowedOrigins: readAllowedOrigins(env),
    oauth,
    tlsKeyPath: env.HOMEBOX_MCP_TLS_KEY?.trim() || undefined,
    tlsCertPath: env.HOMEBOX_MCP_TLS_CERT?.trim() || undefined,
    dataDir: env.HOMEBOX_MCP_DATA_DIR?.trim() || undefined,
    localFileRoot: env.HOMEBOX_MCP_LOCAL_FILE_ROOT?.trim() || undefined,
    readOnly,
    allowLocalWrites: readBool(env, "HOMEBOX_MCP_ALLOW_LOCAL_WRITES", !readOnly),
    allowExternalUrls: readBool(env, "HOMEBOX_MCP_ALLOW_EXTERNAL_URLS", true),
    allowDestructive: readBool(env, "HOMEBOX_MCP_ALLOW_DESTRUCTIVE", true),
    maxImagePixels,
    heicConcurrency,
    heicTimeoutMs,
    ipRateLimitPerMinute,
    principalRateLimitPerMinute,
    resultMode,
    toolProfile: parseToolProfile(env.HOMEBOX_MCP_TOOL_PROFILE?.trim().toLowerCase() || "standard"),
    toolsInclude: readList(env, "HOMEBOX_MCP_TOOLS_INCLUDE"),
    toolsExclude: readList(env, "HOMEBOX_MCP_TOOLS_EXCLUDE"),
    timeoutMs: readInt(env, "HOMEBOX_API_TIMEOUT_MS", 30_000),
    maxUploadBytes: readInt(env, "HOMEBOX_MCP_MAX_UPLOAD_BYTES", 10 * 1024 * 1024),
    maxDownloadBytes: readInt(env, "HOMEBOX_MCP_MAX_DOWNLOAD_BYTES", 10 * 1024 * 1024),
  };
  if (config.port > 65_535) throw new HomeboxMcpError("config", "HOMEBOX_MCP_PORT must be between 1 and 65535");
  validateConfigSecurity(config);
  return config;
}

export function validateConfigSecurity(config: AppConfig): void {
  config.homeboxBaseUrl = normalizeHomeboxUrl(config.homeboxBaseUrl);
  validateToolSelection(toolSelection(config));
  if (config.transport === "stdio") {
    // stdio has no listener, OAuth endpoints, TLS or CORS surface; only file access still needs guarding.
    validateLocalFileRoot(config);
    return;
  }
  if (config.oauth?.enabled) validateOAuthUrls(config.oauth);
  validateOAuthResourceBinding(config);
  validateAllowedRedirectOrigins(config);
  if (config.apiToken && isPlaceholderToken(config.apiToken)) {
    throw new HomeboxMcpError("config", "HOMEBOX_MCP_API_TOKEN must be changed from the example placeholder value");
  }
  if (!config.apiToken && !config.oauth?.enabled && !isLocalListenHost(config.host)) {
    throw new HomeboxMcpError("config", "Refusing to listen on a non-local host without HOMEBOX_MCP_API_TOKEN or HOMEBOX_MCP_OAUTH_ENABLED=true");
  }
  if (config.allowedOrigins?.length) {
    config.allowedOrigins = [...new Set(config.allowedOrigins.map((origin) => normalizeOrigin(origin)))];
    if (!config.apiToken && !config.oauth?.enabled) {
      throw new HomeboxMcpError("config", "HOMEBOX_MCP_ALLOWED_ORIGINS requires HOMEBOX_MCP_API_TOKEN or HOMEBOX_MCP_OAUTH_ENABLED=true; cross-origin browser access to an unauthenticated MCP endpoint would expose the Homebox instance to any listed web page");
    }
  }
  validateLocalFileRoot(config);
}

function validateAllowedRedirectOrigins(config: AppConfig): void {
  const origins = config.oauth?.allowedRedirectOrigins;
  if (!origins?.length) return;
  if (!config.oauth?.enabled) {
    throw new HomeboxMcpError("config", `${REDIRECT_ORIGINS_KEY} requires HOMEBOX_MCP_OAUTH_ENABLED=true; it only restricts the OAuth authorization flow`);
  }
  if (origins.length > MAX_ALLOWED_REDIRECT_ORIGINS) {
    throw new HomeboxMcpError("config", `${REDIRECT_ORIGINS_KEY} must list at most ${MAX_ALLOWED_REDIRECT_ORIGINS} origins`);
  }
  config.oauth.allowedRedirectOrigins = [...new Set(origins.map((origin) => normalizeOrigin(origin, REDIRECT_ORIGINS_KEY)))];
}

/**
 * OAuth access tokens are bound to a fixed `resource` identifier. Without an explicit public URL
 * that identifier is derived from the request Host, which is unstable behind a reverse proxy or
 * with multiple DNS aliases and silently invalidates issued tokens.
 */
function validateOAuthResourceBinding(config: AppConfig): void {
  const oauth = config.oauth;
  if (!oauth?.enabled) return;

  if (!oauth.publicUrl) {
    if (isDerivedResourceAllowed(config)) return;
    throw new HomeboxMcpError(
      "config",
      "HOMEBOX_MCP_PUBLIC_URL is required when OAuth is enabled. Without it the OAuth resource identifier is derived from the request Host, which breaks behind a reverse proxy or with multiple hostnames. Local development may omit it only when HOMEBOX_MCP_HOST is loopback, HOMEBOX_MCP_OAUTH_ALLOW_INSECURE_HTTP=true and HOMEBOX_MCP_TRUST_PROXY is unset.",
    );
  }

  const publicPath = normalizePathname(new URL(oauth.publicUrl).pathname);
  if (publicPath !== normalizePathname(config.mcpPath)) {
    throw new HomeboxMcpError(
      "config",
      `HOMEBOX_MCP_PUBLIC_URL path must match HOMEBOX_MCP_PATH (${config.mcpPath}); got '${publicPath}'. The public URL must point at the MCP endpoint itself, for example https://mcp.example.com${config.mcpPath}`,
    );
  }
}

/** Loopback-only development listeners may derive the resource identifier from the request. */
function isDerivedResourceAllowed(config: AppConfig): boolean {
  return isLocalListenHost(config.host) && Boolean(config.oauth?.allowInsecureHttp) && !config.trustProxy;
}

function normalizePathname(value: string): string {
  const trimmed = value.replace(/\/+$/, "");
  return trimmed || "/";
}

function validateOAuthUrls(oauth: OAuthConfig): void {
  if (!oauth.enabled) return;
  validateOAuthUrl(oauth.publicUrl, "HOMEBOX_MCP_PUBLIC_URL", oauth.allowInsecureHttp);
  validateOAuthUrl(oauth.issuer, "HOMEBOX_MCP_OAUTH_ISSUER", oauth.allowInsecureHttp);
}

function validateOAuthUrl(raw: string | undefined, key: string, allowInsecureHttp: boolean): void {
  if (!raw) return;
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new HomeboxMcpError("config", `Invalid ${key}: ${(error as Error).message}`);
  }
  if (!allowInsecureHttp && url.protocol !== "https:") {
    throw new HomeboxMcpError("config", `${key} must use HTTPS when OAuth is enabled`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new HomeboxMcpError("config", `${key} must use HTTP or HTTPS`);
  }
  if (url.username || url.password || url.hash) {
    throw new HomeboxMcpError("config", `${key} must not include credentials or a fragment`);
  }
}

function validateLocalFileRoot(config: AppConfig): void {
  if (!config.localFileRoot) return;
  let localRoot: string;
  try {
    localRoot = realpathSync(resolve(config.localFileRoot));
    if (!statSync(localRoot).isDirectory()) throw new Error("not a directory");
  } catch (error) {
    throw new HomeboxMcpError("config", `HOMEBOX_MCP_LOCAL_FILE_ROOT must reference an existing directory: ${(error as Error).message}`);
  }
  config.localFileRoot = localRoot;
  if (samePath(localRoot, parse(localRoot).root)) {
    throw new HomeboxMcpError("config", "HOMEBOX_MCP_LOCAL_FILE_ROOT must not be a filesystem root");
  }

  const sensitivePaths: Array<[string, string | undefined]> = [
    ["HOMEBOX_MCP_DATA_DIR", config.dataDir],
    ["HOMEBOX_MCP_TLS_KEY", config.tlsKeyPath],
    ["HOMEBOX_MCP_TLS_CERT", config.tlsCertPath],
  ];
  for (const [key, value] of sensitivePaths) {
    if (value && containsPath(localRoot, resolvedExistingPath(value))) {
      throw new HomeboxMcpError("config", `HOMEBOX_MCP_LOCAL_FILE_ROOT must not contain or equal ${key}`);
    }
  }
}

function resolvedExistingPath(value: string): string {
  try {
    return realpathSync(resolve(value));
  } catch {
    return resolve(value);
  }
}

function containsPath(parent: string, candidate: string): boolean {
  const pathFromParent = relative(pathKey(parent), pathKey(candidate));
  return pathFromParent === "" || (pathFromParent !== ".." && !pathFromParent.startsWith(`..${sep}`) && !isAbsolute(pathFromParent));
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isPlaceholderToken(value: string): boolean {
  return ["change-me", "change-me-to-a-random-string", "changeme", "default", "password"].includes(value.trim().toLowerCase());
}

export function isLocalListenHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (["localhost", "127.0.0.1", "::1"].includes(normalized)) return true;
  if (normalized === "0.0.0.0" || normalized === "::" || normalized === "") return false;
  return isIP(normalized) === 4 && normalized.startsWith("127.");
}

export function loadTlsConfig(config: AppConfig): TlsConfig | undefined {
  if (!config.tlsKeyPath && !config.tlsCertPath) return undefined;
  if (!config.tlsKeyPath || !config.tlsCertPath) {
    throw new HomeboxMcpError("config", "Both HOMEBOX_MCP_TLS_KEY and HOMEBOX_MCP_TLS_CERT are required for HTTPS");
  }
  return {
    key: readFileSync(config.tlsKeyPath),
    cert: readFileSync(config.tlsCertPath),
  };
}

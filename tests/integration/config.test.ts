import { describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";

const base = { HOMEBOX_BASE_URL: "http://127.0.0.1:1" };

describe("boolean configuration", () => {
  it.each(["enabled", "y", "ture", "2"])("refuses to start with HOMEBOX_MCP_READ_ONLY=%s", (value) => {
    expect(() => loadConfig({ ...base, HOMEBOX_MCP_READ_ONLY: value })).toThrow(/HOMEBOX_MCP_READ_ONLY must be true or false/);
  });

  it.each(["HOMEBOX_MCP_OAUTH_ENABLED", "HOMEBOX_MCP_OAUTH_ALLOW_INSECURE_HTTP", "HOMEBOX_MCP_ALLOW_LOCAL_WRITES"])("names %s when its value is not recognized", (key) => {
    expect(() => loadConfig({ ...base, [key]: "enabled" })).toThrow(new RegExp(`${key} must be true or false`));
  });

  it.each(["1", "true", "TRUE", " yes ", "on"])("reads '%s' as true", (value) => {
    expect(loadConfig({ ...base, HOMEBOX_MCP_READ_ONLY: value }).readOnly).toBe(true);
  });

  it.each(["0", "false", "False", " no ", "off"])("reads '%s' as false", (value) => {
    expect(loadConfig({ ...base, HOMEBOX_MCP_ALLOW_LOCAL_WRITES: value }).allowLocalWrites).toBe(false);
  });

  it.each(["", "  "])("uses the default for the blank value '%s'", (value) => {
    const config = loadConfig({ ...base, HOMEBOX_MCP_READ_ONLY: value, HOMEBOX_MCP_ALLOW_LOCAL_WRITES: value });
    expect(config.readOnly).toBe(false);
    expect(config.allowLocalWrites).toBe(true);
  });
});

describe("HOMEBOX_BASE_URL", () => {
  it.each([
    ["https://box.example.com", "https://box.example.com"],
    ["https://box.example.com/", "https://box.example.com"],
    ["https://box.example.com:8443/homebox/", "https://box.example.com:8443/homebox"],
    ["https://box.example.com/api", "https://box.example.com"],
    ["https://box.example.com/api/v1/", "https://box.example.com"],
    ["https://box.example.com/homebox/api/v1", "https://box.example.com/homebox"],
    ["https://box.example.com/homebox?tab=1#items", "https://box.example.com/homebox"],
    ["https://box.example.com/my-api", "https://box.example.com/my-api"],
  ])("reads %s as %s", (value, expected) => {
    expect(loadConfig({ HOMEBOX_BASE_URL: value }).homeboxBaseUrl).toBe(expected);
  });
});

import { describe, expect, it } from "vitest";

import type { AppConfig } from "../../src/config.js";
import { startServer } from "../../src/server.js";

describe("HTTP rate limiting", () => {
  it("rejects requests over the health endpoint limit", async () => {
    const started = await startServer(testConfig());
    try {
      const url = new URL("/health", started.url);
      for (let index = 0; index < 120; index += 1) {
        const response = await fetch(url);
        expect(response.status, `request ${index + 1}`).toBe(200);
      }

      const limited = await fetch(url);
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBeTruthy();
      expect(await limited.json()).toMatchObject({ error_description: "Too many requests; retry later" });
    } finally {
      await started.close();
    }
  });
});

function testConfig(): AppConfig {
  return {
    homeboxBaseUrl: "http://127.0.0.1:1",
    host: "127.0.0.1",
    port: 0,
    mcpPath: "/mcp",
    timeoutMs: 5_000,
    maxUploadBytes: 1024 * 1024,
    maxDownloadBytes: 1024 * 1024,
  };
}

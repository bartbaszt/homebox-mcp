import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // The server logs events to stderr; show them only for failed tests.
    silent: "passed-only",
  },
});

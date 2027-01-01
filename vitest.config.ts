import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // Mutation testing copies the tests into .stryker-tmp; a run that stops early leaves them there.
    exclude: [...configDefaults.exclude, "**/.stryker-tmp/**"],
    globalSetup: ["tests/support/reserve-blocked-ports.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // The server logs events to stderr; show them only for failed tests.
    silent: "passed-only",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // These run only in child processes and a worker, which the coverage of the test run does not see.
      exclude: ["src/index.ts", "src/stdio.ts", "src/heic-worker.ts"],
      reporter: ["text-summary", "html", "lcov"],
      // A ratchet: `npm run coverage:ratchet` raises these after an improvement. Never lower them to make a change pass.
      thresholds: {
        statements: 89,
        branches: 82,
        functions: 90,
        lines: 92,
        "src/config.ts": { statements: 88, branches: 85, functions: 100, lines: 91 },
        "src/errors.ts": { statements: 96, branches: 96, functions: 100, lines: 96 },
        "src/heic-converter.ts": { statements: 78, branches: 63, functions: 76, lines: 83 },
        "src/homebox-client.ts": { statements: 88, branches: 80, functions: 88, lines: 93 },
        "src/log.ts": { statements: 100, branches: 90, functions: 100, lines: 100 },
        "src/oauth-store.ts": { statements: 86, branches: 79, functions: 98, lines: 92 },
        "src/request-context.ts": { statements: 100, branches: 66, functions: 100, lines: 100 },
        "src/server.ts": { statements: 85, branches: 79, functions: 86, lines: 89 },
        "src/session-store.ts": { statements: 100, branches: 96, functions: 100, lines: 100 },
        "src/tool-registrar.ts": { statements: 96, branches: 90, functions: 96, lines: 97 },
        "src/tools-admin.ts": { statements: 94, branches: 96, functions: 89, lines: 95 },
        "src/tools-inventory.ts": { statements: 88, branches: 93, functions: 75, lines: 87 },
        "src/tools.ts": { statements: 96, branches: 78, functions: 83, lines: 95 },
        "src/workflows.ts": { statements: 91, branches: 83, functions: 95, lines: 95 },
      },
    },
  },
});

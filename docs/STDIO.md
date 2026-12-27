# stdio Transport

Homebox MCP speaks MCP over stdin/stdout when started with `--stdio` or
`HOMEBOX_MCP_TRANSPORT=stdio`. Use it for local, single-user harnesses such as Claude Desktop,
IDE agents and CLI clients that launch MCP servers as child processes.

Use the HTTP transport for remote access, OAuth, and multiple Homebox users. stdio has no HTTP
listener, TLS, CORS or OAuth endpoints, so those settings have no effect in stdio mode, except
`HOMEBOX_MCP_OAUTH_ENABLED=true`, which stops startup. An invalid value still stops the start.

## Run

From npm:

```powershell
$env:HOMEBOX_BASE_URL = "https://homebox.example.com"
$env:HOMEBOX_TOKEN = "<Homebox API token>" # optional
npx -y @bartbaszt/homebox-mcp --stdio
```

From a local checkout:

```powershell
npm install
npm run build
$env:HOMEBOX_BASE_URL = "https://homebox.example.com"
$env:HOMEBOX_TOKEN = "<Homebox API token>" # optional
node dist/index.js --stdio
```

During development:

```powershell
$env:HOMEBOX_BASE_URL = "https://homebox.example.com"
npm run dev -- --stdio
```

CLI flags:

```text
--stdio               Serve MCP over stdin/stdout.
--http                Serve MCP over Streamable HTTP (default).
--transport <kind>    stdio or http.
-h, --help            Show usage.
```

`HOMEBOX_MCP_TRANSPORT` selects the transport when no CLI flag is given. A CLI flag wins.

## Authentication

stdio is a single-user transport. Two options work:

- `HOMEBOX_TOKEN` pre-registers a session named `default`. Tools can be called without
  `sessionKey`. `HOMEBOX_USERNAME` is an optional display label for that session.
- Without `HOMEBOX_TOKEN`, call `homebox_login` and pass the returned `sessionKey` to later tools.

OAuth is not available over stdio. `HOMEBOX_MCP_OAUTH_ENABLED=true` is rejected when the stdio
transport is selected. When OAuth is disabled, the HTTP OAuth store is neither read nor written.

## Client Configuration

Most stdio harnesses accept a command, arguments and environment:

```json
{
  "mcpServers": {
    "homebox": {
      "command": "npx",
      "args": ["-y", "@bartbaszt/homebox-mcp", "--stdio"],
      "env": {
        "HOMEBOX_BASE_URL": "https://homebox.example.com",
        "HOMEBOX_TOKEN": "<Homebox API token>"
      }
    }
  }
}
```

Adjust the environment for the client. From a local checkout, use `"command": "node"` and
`"args": ["C:\\path\\to\\homebox-mcp\\dist\\index.js", "--stdio"]` instead. On POSIX systems
use a normal absolute path such as `/opt/homebox-mcp/dist/index.js`.

## Environment

| Variable | Purpose |
| --- | --- |
| `HOMEBOX_BASE_URL` | Required. Homebox instance URL, including the path when a reverse proxy serves Homebox under one, without `/api/v1`. `HOMEBOX_URL` is an alias. |
| `HOMEBOX_TOKEN` | Optional Homebox token for the `default` session. |
| `HOMEBOX_USERNAME` | Optional label for the `default` session. |
| `HOMEBOX_MCP_TRANSPORT` | `stdio` or `http`. CLI flags override it. |
| `HOMEBOX_MCP_LOCAL_FILE_ROOT` | Optional dedicated directory for `filePath` photo and attachment uploads plus `saveTo`/`saveDirectory` attachment downloads. |
| `HOMEBOX_MCP_MAX_IMAGE_PIXELS` | Maximum decoded HEIC pixels. Default `40000000`. |
| `HOMEBOX_MCP_HEIC_CONCURRENCY` | Concurrent HEIC workers, 1–4. Default `1`. |
| `HOMEBOX_MCP_HEIC_TIMEOUT_MS` | HEIC worker timeout. Default `30000`. |
| `HOMEBOX_MCP_READ_ONLY` | `true` blocks every Homebox write except login/logout and hides the tools that only write. Reads still work. An unknown value stops the server at startup. |
| `HOMEBOX_MCP_ALLOW_LOCAL_WRITES` | Allows `saveTo`/`saveDirectory` downloads. Defaults to `!HOMEBOX_MCP_READ_ONLY`. |
| `HOMEBOX_MCP_ALLOW_DESTRUCTIVE` | Default `true`. `false` blocks deletes, the CSV import (it can replace whole items), the inventory wipe and the reset of time fields, and hides their tools. Edits still work. |
| `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS` | Default `true`. `false` blocks photo URLs, external link attachments and their download, notifier create, update and test, and collection ZIP import. |
| `HOMEBOX_MCP_RESULT_MODE` | `structured` (default) or `compatible` (structured data also as JSON text). |
| `HOMEBOX_MCP_IP_RATE_LIMIT_PER_MINUTE` | Pre-auth per-IP MCP limit. Default `300`. |
| `HOMEBOX_MCP_PRINCIPAL_RATE_LIMIT_PER_MINUTE` | Post-auth per-principal MCP limit. Default `1200`. |
| `HOMEBOX_MCP_TOOL_PROFILE` | `standard` (default, 25 tools), `extended` (42), `full` (91), `attachments` (12) or `none`. See [Tool Profiles](USER-GUIDE.md#tool-profiles). |
| `HOMEBOX_MCP_TOOLS_INCLUDE` | Comma-separated tool names or `group:<name>` to add to the profile. |
| `HOMEBOX_MCP_TOOLS_EXCLUDE` | Comma-separated tool names or `group:<name>` to remove. Wins over the include list. |
| `HOMEBOX_API_TIMEOUT_MS` | Homebox request timeout. |
| `HOMEBOX_MCP_MAX_UPLOAD_BYTES` | Upload size limit. |
| `HOMEBOX_MCP_MAX_DOWNLOAD_BYTES` | Download size limit. |

HTTP-only settings such as `HOMEBOX_MCP_HOST`, `HOMEBOX_MCP_PORT`, `HOMEBOX_MCP_API_TOKEN`,
`HOMEBOX_MCP_ALLOWED_ORIGINS`, TLS paths and OAuth options have no effect in stdio mode, but they must be valid. For `HOMEBOX_MCP_OAUTH_ENABLED`, see [Authentication](#authentication).

## Security Notes

- Keep the token out of shell history and committed files. Prefer the harness secret store or a
  protected environment file.
- Never log to stdout in stdio mode. Stdout is the MCP protocol stream; write diagnostics to
  stderr. The server writes its own warnings and errors there, one JSON object per line. The
  messages about start and stop are plain text.
- `HOMEBOX_MCP_LOCAL_FILE_ROOT` remains confined in stdio mode: file paths must resolve beneath
  that directory, and it must not contain the OAuth data directory or TLS material. Saved
  downloads use exclusive creation and never overwrite existing files.
- Public URL downloads keep the same SSRF checks in both transports.

## Tests

The stdio integration test launches the real CLI against a mock Homebox:

```powershell
npx vitest run tests/integration/stdio.test.ts
```

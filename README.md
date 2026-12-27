![Homebox MCP](assets/branding/readme-banner.svg)

# Homebox MCP

Unofficial third-party MCP server for Homebox. It is not affiliated with or endorsed by Homebox.

[![CI](https://img.shields.io/github/actions/workflow/status/bartbaszt/homebox-mcp/docker.yml?branch=master&label=CI&style=flat-square)](https://github.com/bartbaszt/homebox-mcp/actions/workflows/docker.yml)
[![npm](https://img.shields.io/npm/v/@bartbaszt/homebox-mcp?label=npm&style=flat-square)](https://www.npmjs.com/package/@bartbaszt/homebox-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-listed-blue?style=flat-square)](https://registry.modelcontextprotocol.io/?q=homebox-mcp)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue?style=flat-square)](LICENSE)
[![Homebox MCP on mcprush](https://mcprush.com/badge/bartbaszt-homebox-mcp/score.svg)](https://mcprush.com/to/bartbaszt-homebox-mcp?ref=badge)
[![Homebox MCP MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/bartbaszt/homebox-mcp/badges/score.svg)](https://glama.ai/mcp/servers/bartbaszt/homebox-mcp)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/bartbaszt/homebox-mcp)

The server exposes one configured Homebox instance to external agents over MCP Streamable HTTP, or to local harnesses over stdio. It supports many Homebox users through ChatGPT-compatible OAuth connections or in-memory `sessionKey` sessions, and exposes Homebox groups as collections: tools take an optional `collectionId` and use the user's default collection without it.

This project was built with AI assistance.

## Table of Contents

- [Quick Start](#quick-start)
- [Features](#features)
- [Server Next To Homebox](#server-next-to-homebox)
- [Local stdio](#local-stdio)
- [For Agents](#for-agents)
- [Tools](#tools)
- [Update Rules](#update-rules)
- [Homebox v0.27 Compatibility](#homebox-v027-compatibility)
- [Tests](#tests)
- [License](#license)

## Quick Start

Requires Node.js 24 or newer for the npm/stdio path, or Docker for the container path.

Local stdio, for Claude Desktop, IDE agents and other stdio-only harnesses:

```powershell
$env:HOMEBOX_BASE_URL = "https://homebox.example.com"
$env:HOMEBOX_TOKEN = "<Homebox API token>"   # optional default session
npx -y @bartbaszt/homebox-mcp --stdio
```

Without `HOMEBOX_TOKEN`, call `homebox_login` first and pass the returned `sessionKey`.

![Quick Start over stdio with HOMEBOX_TOKEN](assets/quick-start-stdio.gif)

Server beside Homebox, for a shared HTTP deployment:

```bash
mkdir -p /srv/homebox-mcp && cd /srv/homebox-mcp
# create compose.yml and .env (templates: docs/DEPLOYMENT.md)
docker compose pull
docker compose up -d
```

Then connect agents to `http://<host>:<port>/mcp`. Authenticate to the MCP endpoint with `HOMEBOX_MCP_API_TOKEN` or OAuth. With a static token, call `homebox_login` to get a Homebox `sessionKey`; OAuth connectors bind the Homebox session during consent.

## Features

- Remote MCP endpoint over HTTP or direct HTTPS.
- Native stdio transport for local MCP harnesses (`--stdio` or `HOMEBOX_MCP_TRANSPORT=stdio`), with an optional `HOMEBOX_TOKEN` default session.
- MCP endpoint bearer-token guard or OAuth 2.1 authorization-code + PKCE for external access.
- ChatGPT Apps/Connectors OAuth flow with DCR, protected resource metadata and bearer tokens stored by the MCP client.
- Homebox username/password login tool; password is never stored.
- Multiple concurrent users via in-memory session keys.
- Named tools for status, auth, collections, groups, statistics, items, attachments, locations, tags, custom fields and higher-level item workflows.
- Generic `homebox_api_request` for version-specific `/api/v1/...` endpoints.
- Safe entity update helper that GET-merge-PUTs full payloads to avoid partial PUT field loss.
- Targets Homebox v0.27.1 (Entity API): items and locations are unified under `/api/v1/entities/*`. The legacy `/v1/items/*` and `/v1/locations/*` endpoints were removed in v0.26.0 and are not supported.
- v0.27 coverage: tag CRUD, group CRUD + invitations + members, group statistics, group ZIP export/import, bill of materials, actions, API keys, user self/settings/password, user registration and password reset, logout-all, labelmaker labels, asset by asset ID, barcode lookup and QR code. Entity listing supports tag AND matching, entity-type filters and sort direction; `locationId` is a separate location override from `parentId`.

## Server Next To Homebox

Shared HTTP deployment for remote agents and multiple Homebox users. Use it when Homebox runs on a server or NAS.

`HOMEBOX_BASE_URL` is the Homebox address as seen from the MCP server. It can stay private, such as `http://homebox:3000` on a shared Docker network. Only the MCP endpoint needs a public HTTPS URL, and only when agents connect remotely or OAuth/ChatGPT is used. If a reverse proxy serves Homebox under a path, include it (`https://example.com/homebox`), without `/api/v1` and without a page such as `/home`.

### Docker Compose

Pre-built public images are on GitHub Container Registry, no login required:

```bash
mkdir -p /srv/homebox-mcp && cd /srv/homebox-mcp
# create compose.yml and .env (templates: docs/DEPLOYMENT.md)
docker compose pull
docker compose up -d
docker compose logs -f homebox-mcp
```

Image: `ghcr.io/bartbaszt/homebox-mcp`

| Tag | Points to | Use for |
|---|---|---|
| `X.Y.Z` | one immutable release | production, reproducible deploys |
| `X.Y` | newest patch in that minor line | production with automatic patches |
| `latest` | newest release | casual deploys |
| `edge` | current `master` | testing unreleased changes |
| `sha-<commit>` | one commit | debugging |

Pre-1.0 a minor bump may break configuration, so `X.Y` only tracks patches. The running version is reported by `GET /health` and in the MCP `serverInfo`.

Healthcheck, with the example compose port mapping from [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md):

```bash
curl http://127.0.0.1:3101/health
```

Full deployment runbook: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

### From Source (HTTP)

```powershell
npm install
Copy-Item .env.example .env
# edit .env
npm run build
npm start
```

`npm start` reads `.env` from the current directory. Variables that are already set in the shell win. The template holds container values, so for a local start change:

```dotenv
HOMEBOX_BASE_URL=https://homebox.example.com
HOMEBOX_MCP_HOST=127.0.0.1
HOMEBOX_MCP_API_TOKEN=long-random-token # or enable OAuth below
# Keep this only with OAuth, and point it to a private local directory:
# HOMEBOX_MCP_DATA_DIR=C:\homebox-mcp-data
```

Default local endpoint:

```text
http://127.0.0.1:3000/mcp
```

The Node default listener is `127.0.0.1`. Docker sets `HOMEBOX_MCP_HOST=0.0.0.0`, and startup fails unless `HOMEBOX_MCP_API_TOKEN` is set or OAuth is enabled. Placeholder API tokens such as `change-me` are rejected.

External agents connect to the public address and send:

```text
Authorization: Bearer <HOMEBOX_MCP_API_TOKEN>
```

### ChatGPT Setup

In ChatGPT → Settings → Connectors (or MCP Apps):

| Field | Value |
|---|---|
| **Name** | Homebox |
| **URL** | `https://mcp.example.com/mcp` |
| **Auth** | OAuth (auto-discovered via `/.well-known/oauth-protected-resource`) |

On first connection, ChatGPT opens a consent screen that names the requesting client and the host that will receive the authorization code, and a login form where you enter Homebox credentials once. The password is discarded; ChatGPT stores the OAuth token pair in connector settings. Subsequent tool calls work without `sessionKey`.

### OAuth (ChatGPT Connectors)

For ChatGPT Apps/Connectors, enable OAuth instead of asking the model to call `homebox_login`:

```powershell
$env:HOMEBOX_MCP_OAUTH_ENABLED = "true"
$env:HOMEBOX_MCP_PUBLIC_URL = "https://mcp.example.com/mcp"
$env:HOMEBOX_MCP_TRUST_PROXY = "127.0.0.1,::1" # exact reverse-proxy addresses/CIDRs
$env:HOMEBOX_MCP_DATA_DIR = "C:\homebox-mcp-data" # persist OAuth clients/tokens across restarts
npm start
```

`HOMEBOX_MCP_PUBLIC_URL` is mandatory when OAuth is enabled and must point at the exact public MCP endpoint, including the `HOMEBOX_MCP_PATH` path (`/mcp` by default). OAuth access tokens are bound to that URL as their `resource` identifier.

Consent screen behavior, redirect allowlist, token lifetimes, refresh rotation and persistence: see [OAuth Details in docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#oauth-details).

### HTTPS

Preferred production setup: run this service on internal HTTP and terminate TLS in a reverse proxy.

Direct Node HTTPS is also supported:

```powershell
$env:HOMEBOX_MCP_TLS_KEY = "C:\certs\homebox-mcp.key"
$env:HOMEBOX_MCP_TLS_CERT = "C:\certs\homebox-mcp.crt"
npm start
```

## Local stdio

Claude Desktop and other stdio-only clients can launch the server directly, without `mcp-remote`:

```powershell
$env:HOMEBOX_BASE_URL = "https://homebox.example.com"
$env:HOMEBOX_TOKEN = "<Homebox API token>" # optional default session
npx -y @bartbaszt/homebox-mcp --stdio
```

From a local checkout, use `npm run build` and then `node dist/index.js --stdio`.

`HOMEBOX_TOKEN` pre-registers a session named `default`, so tools can be called without `sessionKey`. Without it, call `homebox_login` first and pass the returned `sessionKey`. Stdout carries the MCP protocol; diagnostics go to stderr.

stdio is single-user: no HTTP listener, TLS, CORS or OAuth. Client configuration, CLI flags and auth details: [`docs/STDIO.md`](docs/STDIO.md).

## For Agents

![stdio compared with HTTP and OAuth](assets/transports.svg)

| Connection | Authentication | `sessionKey` |
|---|---|---|
| OAuth connector (HTTP) | OAuth access token | Not needed; tool-level `sessionKey` and raw `token` are rejected |
| HTTP with MCP API token | `Authorization: Bearer <HOMEBOX_MCP_API_TOKEN>` | From `homebox_login` |
| stdio | `HOMEBOX_TOKEN` or `homebox_login` | Optional; `default` session exists when `HOMEBOX_TOKEN` is set |

- `HOMEBOX_MCP_TOOL_PROFILE`: `full` (default), `core` or `attachments`.
- `HOMEBOX_MCP_READ_ONLY=true` blocks Homebox writes. `HOMEBOX_MCP_ALLOW_LOCAL_WRITES` controls local saves.
- `HOMEBOX_MCP_LOCAL_FILE_ROOT` enables `filePath` uploads and `saveTo` downloads. Never point it at secrets.
- `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` blocks photo URLs, notifier changes and tests, and group ZIP import, so a prompt injection cannot send data to a URL of its choice through them.
- Destructive tools require `confirm=true`.

Connection, auth, safety and update rules in full: [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md).

## Tools

Named tools cover auth, collections/groups, statistics, entities (items and locations), attachments, maintenance, entity types and templates, notifiers, tags, custom fields, users, API keys, assets, barcode/QR and higher-level item workflows. `homebox_api_request` is the generic escape hatch for version-specific `/api/v1/...` endpoints.

`HOMEBOX_MCP_TOOL_PROFILE` filters registration: `full` (default), `core` (reads, auth, common inventory writes) or `attachments` (attachment/photo tools plus auth).

Full tool list, endpoints and version gaps: [docs/API-COVERAGE.md](docs/API-COVERAGE.md). Usage workflows: [docs/USER-GUIDE.md](docs/USER-GUIDE.md).

## Update Rules

> [!WARNING]
> `PUT /entities/{id}` requires a full entity payload. GET the entity, merge your changes, then PUT (`homebox_update_item` does this). A partial PUT can drop fields and tags, and `fields: []` removes all custom fields. Convert the `parent` object from GET into `parentId`, strip full `parent`, `entityType` and `tags` objects, and preserve tags via `tagIds`.

> [!WARNING]
> `parentId` is containment; `locationId` is the separate v0.27 location override. With no parent, Homebox makes `locationId` the parent location. A different location parent is rejected.

> [!WARNING]
> PATCH accepts only `entityTypeId`, `parentId`, `locationId`, `quantity` and `tagIds`. Purchase, serial, notes and custom-field updates need GET-merge-PUT, never PATCH. Custom fields need `type` plus the matching value key; workflows emit `type:"text"`. Use `purchaseTime`/`purchaseDate` for the purchase date (workflows emit `purchaseDate`).

## Homebox v0.27 Compatibility

This server targets Homebox v0.27.1 (Entity API). Items and locations are unified under `/api/v1/entities/*`. Item-named tools and entity-named tools both route to `/entities/*`:

| Tool family                                     | Endpoint                       |
| ----------------------------------------------- | ------------------------------ |
| Inventory CRUD (`homebox_*_item`, `homebox_*_entity`) | `/api/v1/entities/*`       |
| Attachments (`homebox_*_attachment`, `homebox_*_entity_attachment`) | `/api/v1/entities/{id}/attachments/*` |
| `homebox_set_primary_attachment`                | `PUT /entities/{id}/attachments/{id}` with `{primary: true, type: "photo"}` |
| `homebox_list_locations`                        | `/api/v1/entities?isLocation=true` |
| `homebox_create_location`                       | `POST /api/v1/entities` with the location `entityTypeId` |
| `homebox_update_location` / `homebox_delete_location` | `/api/v1/entities/{id}`   |
| `homebox_list_custom_fields(_values)` / `homebox_list_entity_field_names(_values)` | `/api/v1/entities/fields(/values)` |
| `homebox_list_entities_tree`                    | `/api/v1/entities/tree`        |
| `homebox_export_entities` / `homebox_import_entities` | `/api/v1/entities/(export\|import)` |
| `homebox_list_entity_maintenance`               | `/api/v1/entities/{id}/maintenance` |

`homebox_create_item` accepts only basic item fields; use `homebox_create_item_full` when purchase, serial, notes or custom fields are needed. Homebox `assetId` may be auto-generated; external order IDs such as AliExpress `AE-*` belong in `notes` or custom fields unless overwriting `assetId` is explicitly intended.

Update rules: see [Update Rules](#update-rules).

## Tests

```powershell
npm run build
npm test
```

Real read-only E2E with HomeboxAiHelper credentials:

```powershell
$env:HOMEBOX_E2E = "1"
$env:HOMEBOX_TEST_ACCESS_FILE = "C:\path\to\HomeboxAiHelper\.test-access"
npm run test:e2e
```

Write E2E runs only with an explicit destructive flag, creates uniquely named test data, and deletes it afterwards. Use a dedicated test account:

```powershell
$env:HOMEBOX_E2E_DESTRUCTIVE = "1"
npm run test:e2e
```

The same `HOMEBOX_E2E=1` run includes the real OAuth consent and PKCE flow.

CI runs all E2E suites against a disposable Homebox container. To do the same locally, set `HOMEBOX_E2E_URL` as described in [docs/TESTING.md](docs/TESTING.md#disposable-instance).

Do not commit `.env`, `.test-access`, tokens, credentials, or captured request bodies containing secrets.

## License

This project is licensed under the GNU Affero General Public License v3.0 or later.

You may use, modify, host, and redistribute this software, including commercially, provided that you comply with the AGPL. In particular, if you modify this project and make it available to users over a network, you must offer those users access to the corresponding source code of your modified version.

See [LICENSE](LICENSE) for details.

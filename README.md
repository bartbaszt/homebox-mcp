# Homebox MCP

Unofficial third-party MCP server for Homebox. It is not affiliated with or endorsed by Homebox.

The server exposes one configured Homebox instance to external agents over MCP Streamable HTTP, or to local harnesses over stdio. It supports many Homebox users through ChatGPT-compatible OAuth connections or in-memory `sessionKey` sessions, and exposes Homebox groups as collections.

This project was built with AI assistance.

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

## Setup

From source:

```powershell
npm install
Copy-Item .env.example .env
# edit .env
npm run build
npm start
```

Or run the published package without a local checkout:

```powershell
npx -y @bartbaszt/homebox-mcp --stdio
```

The package is published on npm as `@bartbaszt/homebox-mcp` and listed in the official MCP Registry as `io.github.bartbaszt/homebox-mcp`.

Required env:

```powershell
$env:HOMEBOX_BASE_URL = "https://homebox.example.com"
$env:HOMEBOX_MCP_API_TOKEN = "long-random-token" # or enable OAuth below
```

Default local endpoint:

```text
http://127.0.0.1:3000/mcp
```

The Node default listener is `127.0.0.1`. Docker sets `HOMEBOX_MCP_HOST=0.0.0.0`, and startup fails unless `HOMEBOX_MCP_API_TOKEN` is set or OAuth is enabled. Placeholder API tokens such as `change-me` are rejected.

### Local stdio harnesses

Claude Desktop and other stdio-only clients can launch the server directly, without `mcp-remote`:

```powershell
$env:HOMEBOX_BASE_URL = "https://homebox.example.com"
$env:HOMEBOX_TOKEN = "<Homebox API token>" # optional default session
npx -y @bartbaszt/homebox-mcp --stdio
```

From a local checkout, use `npm run build` and then `node dist/index.js --stdio`.

`HOMEBOX_TOKEN` pre-registers a session named `default`, so tools can be called without `sessionKey`. Without it, call `homebox_login` first and pass the returned `sessionKey`. Stdout carries the MCP protocol; diagnostics go to stderr. See [docs/STDIO.md](docs/STDIO.md) for a client configuration example.

External agents should connect to the public address and send:

```text
Authorization: Bearer <HOMEBOX_MCP_API_TOKEN>
```

## Docker Compose Deployment

Pre-built public images are on GitHub Container Registry, no login required. On the target host:

```bash
mkdir -p /srv/homebox-mcp && cd /srv/homebox-mcp
# create compose.yml and .env (see docs/DEPLOYMENT.md for templates)
docker compose pull
docker compose up -d
docker compose logs -f homebox-mcp
```

Image: `ghcr.io/bartbaszt/homebox-mcp`

| Tag | Points to | Use for |
|---|---|---|
| `0.1.0` | one immutable release | production, reproducible deploys |
| `0.1` | newest patch in that minor line | production with automatic patches |
| `latest` | newest release | casual deploys |
| `edge` | current `master` | testing unreleased changes |
| `sha-<commit>` | one commit | debugging |

Pre-1.0 a minor bump may break configuration, so `0.1` only tracks patches. The running version is reported by `GET /health` and in the MCP `serverInfo`.

Healthcheck:

```bash
curl http://127.0.0.1:3000/health
```

Full user guide: [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md).

Full deployment runbook including ChatGPT setup: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## ChatGPT Setup

In ChatGPT → Settings → Connectors (or MCP Apps):

| Field | Value |
|---|---|
| **Name** | Homebox |
| **URL** | `https://mcp.example.com/mcp` |
| **Auth** | OAuth (auto-discovered via `/.well-known/oauth-protected-resource`) |

On first connection, ChatGPT opens a consent screen that names the requesting client and the host that will receive the authorization code, and a login form where you enter Homebox credentials once. The password is discarded; ChatGPT stores the OAuth token pair in connector settings. Subsequent tool calls work without `sessionKey`.

## ChatGPT OAuth

For ChatGPT Apps/Connectors, enable OAuth instead of asking the model to call `homebox_login`:

```powershell
$env:HOMEBOX_MCP_OAUTH_ENABLED = "true"
$env:HOMEBOX_MCP_PUBLIC_URL = "https://mcp.example.com/mcp"
$env:HOMEBOX_MCP_TRUST_PROXY = "127.0.0.1,::1" # exact reverse-proxy addresses/CIDRs
$env:HOMEBOX_MCP_DATA_DIR = "C:\homebox-mcp-data" # persist OAuth clients/tokens across restarts
npm start
```

`HOMEBOX_MCP_PUBLIC_URL` is mandatory when OAuth is enabled and must point at the exact public MCP endpoint, including the `HOMEBOX_MCP_PATH` path (`/mcp` by default). OAuth access tokens are bound to that URL as their `resource` identifier; without it the identifier would be derived from the request `Host` header, which changes behind a reverse proxy or across DNS aliases and silently invalidates issued tokens. A startup error is raised if the value is missing or if its path does not match `HOMEBOX_MCP_PATH`.

The only exception is local development: the public URL may be omitted when `HOMEBOX_MCP_HOST` is loopback, `HOMEBOX_MCP_OAUTH_ALLOW_INSECURE_HTTP=true` and `HOMEBOX_MCP_TRUST_PROXY` is unset. Production OAuth requires HTTPS.

The MCP server then exposes:

- `GET /.well-known/oauth-protected-resource`
- `GET /.well-known/oauth-authorization-server`
- `POST /oauth/register` for dynamic client registration.
- `GET/POST /oauth/authorize` with a consent screen and Homebox login form.
- `POST /oauth/token` for authorization-code and refresh-token grants.

### Consent screen

Dynamic client registration is open by default, so any client can register a redirect URI. The consent screen is what keeps that from turning into silent delegated access: before any authorization code is issued it shows the requesting client name (as declared by the client, explicitly marked unverified), the host that will receive the authorization code, the requested scope, the MCP server `resource` and the client ID.

- An authorization code is only issued when the user presses **Authorize**. `POST /oauth/authorize` requires `action=allow`; a request without a decision is answered with the consent screen again, never with a code.
- **Cancel** sends `action=deny`, which redirects back to the client with `error=access_denied` and does not touch the submitted Homebox credentials.
- The page is served with `Content-Security-Policy` (`default-src 'none'`, hashed inline stylesheet, `form-action 'self' <redirect-origin>`, `base-uri 'none'`, `frame-ancestors 'none'`), `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

If you receive an `/oauth/authorize` link you did not start from your own client, press Cancel. The only field on that page that this server can verify is the redirect host.

Optional OAuth env:

- `HOMEBOX_MCP_OAUTH_ISSUER`: external issuer origin if different from `HOMEBOX_MCP_PUBLIC_URL` origin.
- `HOMEBOX_MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS`: comma-separated allowlist of exact OAuth client redirect origins (for example `https://chatgpt.com`), at most 16. Unset means dynamic client registration accepts any HTTPS redirect origin (plus loopback HTTP), which is what browser connectors need out of the box. **Recommended for self-hosted deployments**: setting it blocks registration and authorization for every other origin, which removes the consent-phishing vector entirely instead of relying on the user reading the consent screen. Entries must be bare origins without path, query, fragment or credentials; `*` is rejected. A loopback entry without a port (`http://127.0.0.1`) matches any port, because native clients bind a random loopback port per RFC 8252 section 7.3. The allowlist is enforced both at `POST /oauth/register` and at `/oauth/authorize`, so tightening it also invalidates clients already stored in `oauth-store.json`.
- `HOMEBOX_MCP_OAUTH_AUTH_CODE_TTL_SECONDS`: authorization code lifetime, default `300`.
- `HOMEBOX_MCP_OAUTH_ACCESS_TOKEN_TTL_SECONDS`: access token lifetime, default `3600`.
- `HOMEBOX_MCP_OAUTH_REFRESH_TOKEN_TTL_SECONDS`: refresh token lifetime, default `2592000`.
- `HOMEBOX_MCP_OAUTH_ALLOW_INSECURE_HTTP`: local/test escape hatch; do not use in production.
- `HOMEBOX_MCP_DATA_DIR`: optional writable directory for `oauth-store.json`. Set this for ChatGPT connectors so OAuth client registrations and tokens survive restarts.

Optional browser clients:

- `HOMEBOX_MCP_ALLOWED_ORIGINS`: comma-separated list of exact browser origins (for example `https://app.example.com`) that may call the MCP endpoint cross-origin. Unset by default, which means no CORS headers are sent and browsers keep blocking cross-origin calls. `*` is rejected; so is any entry with a path, query, fragment or credentials. Setting it requires `HOMEBOX_MCP_API_TOKEN` or OAuth, because cross-origin access to an unauthenticated endpoint would hand the listed pages full control of the Homebox instance. Preflight `OPTIONS` requests are answered before authentication, `Mcp-Session-Id` and `WWW-Authenticate` are exposed to the client.

Optional local photo access:

- `HOMEBOX_MCP_LOCAL_FILE_ROOT`: optional root enabling workflow `filePath` photo uploads, attachment upload `filePath`, and attachment download `saveTo`/`saveDirectory`. Without it, these are disabled. Resolved files must remain beneath this root. Never point it at `HOMEBOX_MCP_DATA_DIR` or another directory containing OAuth data or secrets.

Optional safety control:

- `HOMEBOX_MCP_READ_ONLY`: set to `true` to reject every Homebox write at the client layer, including `homebox_api_request` and destructive actions. Reads, tool discovery, login and logout still work. `GET /health` reports `readOnly`. This is defense in depth, not a replacement for Homebox authorization.
- `HOMEBOX_MCP_ALLOW_LOCAL_WRITES`: controls `saveTo`/`saveDirectory` downloads under `HOMEBOX_MCP_LOCAL_FILE_ROOT`. Unset defaults to the opposite of read-only, so read-only mode also blocks local saves. Set `true` to allow local saves while Homebox stays read-only, or `false` to block them in normal mode. `GET /health` reports `allowLocalWrites`.
- `HOMEBOX_MCP_IP_RATE_LIMIT_PER_MINUTE` / `HOMEBOX_MCP_PRINCIPAL_RATE_LIMIT_PER_MINUTE`: pre-auth per-IP and post-auth per-principal MCP request limits. Defaults are `300` and `1200`.
- `HOMEBOX_MCP_RESULT_MODE`: `structured` (default) keeps short text plus `structuredContent`; `compatible` also renders structured data as JSON text for older clients.
- Destructive tools require `confirm=true` in the call: deletes, duplicate-photo cleanup, inventory wipe, time-field zeroing, member removal, and mutating `homebox_api_request` calls. This gate is independent of read-only mode.
- `HOMEBOX_MCP_TOOL_PROFILE`: `full` (default), `core` or `attachments`. Profiles filter registration so harnesses with small tool limits see fewer tools: `core` keeps reads, auth and common inventory writes; `attachments` keeps attachment/photo tools plus auth. `GET /health` reports the active profile.

ChatGPT connects to the public `/mcp` URL. On first auth, the browser form logs into Homebox once, the password is discarded, and ChatGPT stores the OAuth token pair in connector settings. Tool calls can then omit `sessionKey` and raw Homebox tokens.

When using MCP OAuth, tool inputs `sessionKey` and raw `token` are rejected so one OAuth connector cannot use another user's in-memory session.

OAuth client registrations, tokens and mapped Homebox sessions are in-memory unless `HOMEBOX_MCP_DATA_DIR` is set. Docker deployments should mount a private writable `/data` volume and set `HOMEBOX_MCP_DATA_DIR=/data` so restarts do not require reconnecting ChatGPT connectors.

## HTTPS

Preferred production setup: run this service on internal HTTP and terminate TLS in a reverse proxy.

Direct Node HTTPS is also supported:

```powershell
$env:HOMEBOX_MCP_TLS_KEY = "C:\certs\homebox-mcp.key"
$env:HOMEBOX_MCP_TLS_CERT = "C:\certs\homebox-mcp.crt"
npm start
```

## Basic Agent Flow

With OAuth-enabled ChatGPT connectors:

1. Connect the ChatGPT app to the public `/mcp` URL.
2. Review the consent screen, then complete the OAuth login form with Homebox credentials and press Authorize.
3. Call tools directly; `sessionKey` is not required.

With stdio and `HOMEBOX_TOKEN`:

1. Call tools directly; the token is the default session.
2. Call `homebox_list_sessions` to see the `default` session, or `homebox_login` to create another one.

With static MCP auth or local agents:

1. Call `homebox_status` to verify target instance.
2. Call `homebox_login` with Homebox username/password.
3. Store returned `sessionKey` in the agent conversation/session.
4. Pass `sessionKey` to tools like `homebox_list_items`, `homebox_get_item`, `homebox_update_item`.
5. Call `homebox_logout` when done.

## Tools

- Auth: `homebox_login`, `homebox_register_token`, `homebox_refresh_session`, `homebox_logout`, `homebox_logout_homebox`.
- Instance: `homebox_status`, `homebox_list_currencies`, `homebox_api_request`.
- Collections / groups: `homebox_list_collections`, `homebox_get_group`, `homebox_update_group`, `homebox_create_group`, `homebox_delete_group`, `homebox_list_group_invitations`, `homebox_create_group_invitation`, `homebox_accept_group_invitation`, `homebox_delete_group_invitation`, `homebox_list_group_members`, `homebox_remove_group_member`.
- Statistics: `homebox_list_group_statistics`, `homebox_list_location_statistics`, `homebox_list_purchase_price_statistics`, `homebox_list_tag_statistics`.
- Group export/import: `homebox_list_group_exports`, `homebox_start_group_export`, `homebox_get_group_export`, `homebox_delete_group_export`, `homebox_download_group_export_artifact`, `homebox_import_group_zip`.
- Reporting: `homebox_bill_of_materials`.
- Actions: `homebox_action_create_missing_thumbnails`, `homebox_action_ensure_asset_ids`, `homebox_action_ensure_import_refs`, `homebox_action_set_primary_photos`, `homebox_action_wipe_inventory`, `homebox_action_zero_item_time_fields`.
- Items (entities): `homebox_list_items`, `homebox_get_item`, `homebox_create_item`, `homebox_update_item`, `homebox_put_item`, `homebox_patch_item`, `homebox_delete_item`.
- Entities: `homebox_list_entities`, `homebox_create_entity`, `homebox_export_entities`, `homebox_import_entities`, `homebox_get_entity`, `homebox_put_entity`, `homebox_patch_entity`, `homebox_delete_entity`, `homebox_duplicate_entity`, `homebox_get_entity_path`, `homebox_list_entities_tree`, `homebox_list_entity_field_names`, `homebox_list_entity_field_values`.
- Entity attachments/maintenance: `homebox_list_entity_attachments`, `homebox_upload_entity_attachment`, `homebox_create_external_entity_attachment`, `homebox_download_entity_attachment`, `homebox_update_entity_attachment`, `homebox_delete_entity_attachment`, `homebox_list_entity_maintenance`, `homebox_create_entity_maintenance`.
- Entity types/templates: `homebox_list_entity_types`, `homebox_create_entity_type`, `homebox_update_entity_type`, `homebox_delete_entity_type`, `homebox_list_entity_templates`, `homebox_create_entity_template`, `homebox_get_entity_template`, `homebox_update_entity_template`, `homebox_delete_entity_template`, `homebox_create_entity_from_template`.
- Maintenance log: `homebox_list_maintenance` (defaults to `status=both`), `homebox_update_maintenance_entry`, `homebox_delete_maintenance_entry`.
- Notifiers: `homebox_list_notifiers`, `homebox_create_notifier`, `homebox_test_notifier`, `homebox_update_notifier`, `homebox_delete_notifier`.
- Attachments: `homebox_list_attachments`, `homebox_download_attachment`, `homebox_upload_attachment`, `homebox_delete_attachment`, `homebox_set_primary_attachment`.
- Locations/tags/fields: `homebox_list_locations`, `homebox_create_location`, `homebox_update_location`, `homebox_delete_location`, `homebox_list_tags`, `homebox_get_tag`, `homebox_update_tag`, `homebox_delete_tag`, `homebox_list_custom_fields`, `homebox_list_custom_field_values` (requires `field`).
- User/API keys: `homebox_get_user_self`, `homebox_update_user_self`, `homebox_delete_user_self`, `homebox_get_user_settings`, `homebox_update_user_settings`, `homebox_change_password`, `homebox_list_api_keys`, `homebox_create_api_key`, `homebox_delete_api_key`.
- Assets/barcode/QR: `homebox_get_asset_by_asset_id`, `homebox_search_from_barcode`, `homebox_create_qr_code`.
- Workflows: `homebox_resolve_tags`, `homebox_resolve_location`, `homebox_find_or_create_location`, `homebox_create_item_full`, `homebox_upload_primary_photo_from_file`, `homebox_replace_primary_photo`, `homebox_ensure_primary_photo`, `homebox_cleanup_duplicate_photos`, `homebox_upsert_items_bulk`, `homebox_import_items_bulk`.

Workflow photo tools prefer public `imageUrl`/`photoUrl` values. Server-local `filePath` is an explicit operator opt-in: it is disabled unless `HOMEBOX_MCP_LOCAL_FILE_ROOT` is configured, and resolved paths are confined beneath that root. The same root enables `filePath` on attachment and photo uploads (streamed from disk in bounded chunks, except HEIC/HEIF which is decoded to JPEG in a guarded worker with pixel, concurrency and timeout limits) and `saveTo`/`saveDirectory` on attachment downloads (streamed to disk), so file content does not pass through the model context. Never expose `HOMEBOX_MCP_DATA_DIR` through this setting. Direct `base64` is the fallback. Temporary snapshots and `.part` files live under `HOMEBOX_MCP_LOCAL_FILE_ROOT/.homebox-mcp-tmp/<instance>/`; startup cleanup removes only stale instance directories, and saved files must be on the same filesystem because publication uses hard links.

Homebox UI field mapping for item/entity tools:

| Homebox UI | API field |
|---|---|
| Purchase date / Data zakupu | `purchaseTime` (emitted as `purchaseDate`) |
| Purchased from / Zakupiono od | `purchaseFrom` |
| Purchase price / Cena zakupu | `purchasePrice` |
| Manufacturer / Producent | `manufacturer` |
| Model | `modelNumber` |
| Serial number / Numer seryjny | `serialNumber` |
| Notes / Notatki | `notes` |
| Location / Lokalizacja | `parentId` |
| Tags / Tagi | `tagIds` |
| Primary photo / thumbnail | primary attachment / `imageId` |

Use `purchaseTime` (alias) or `purchaseDate` for the purchase date. Workflows emit `purchaseDate` because Homebox ignores `purchaseTime` on POST/PUT/PATCH. Purchase/serial/notes/custom-field updates require `homebox_update_item` GET-merge-PUT, never PATCH. Use `parentId` for containment and `locationId` for the separate v0.27 location override. `customFields` accepts a simple `{ name: value }` object; workflows emit Homebox `fields[]` with `type:"text"` (Homebox PUT 500s on `type:"number"`/`type:"boolean"`).

Recommended purchase/import workflow:

1. Resolve location by name with `homebox_resolve_location` or `homebox_find_or_create_location`.
2. Resolve or create tags with `homebox_resolve_tags`.
3. Create an entity with stable fields: `name`, `description`, `quantity`, `parentId`, `tagIds`.
4. Update `purchasePrice`, `purchaseTime`, `purchaseFrom`, `manufacturer`, `modelNumber`, `notes` with `homebox_update_item` (safe GET-merge-PUT), never PATCH.
5. Upload the primary photo.
6. Verify final fields with `homebox_get_entity`.

For bulk imports, prefer `homebox_import_items_bulk` or `homebox_upsert_items_bulk` over manual orchestration.

## Homebox v0.27 Compatibility

This server targets Homebox v0.27.1 (Entity API). Items and locations are unified under `/api/v1/entities/*`. Item-named tools and entity-named tools both route to `/entities/*`:

| Tool family                                     | Endpoint                       |
| ----------------------------------------------- | ------------------------------ |
| Inventory CRUD (`homebox_*_item`, `homebox_*_entity`) | `/api/v1/entities/*`       |
| Attachments (`homebox_*_attachment`, `homebox_*_entity_attachment`) | `/api/v1/entities/{id}/attachments/*` |
| `homebox_set_primary_attachment`                | `PUT /entities/{id}/attachments/{id}` with `{primary: true}` |
| `homebox_list_locations`                        | `/api/v1/entities?isLocation=true` |
| `homebox_(create|update|delete)_location`        | `/api/v1/entities/{id}`        |
| `homebox_list_custom_fields(_values)` / `homebox_list_entity_field_names(_values)` | `/api/v1/entities/fields(/values)` |
| `homebox_list_entities_tree`                    | `/api/v1/entities/tree`        |
| `homebox_export_entities` / `homebox_import_entities` | `/api/v1/entities/(export|import)` |
| `homebox_list_entity_maintenance`               | `/api/v1/entities/{id}/maintenance` |

Update rules:

- `homebox_create_item` has a strict Homebox v0.27 POST schema limited to `name`, `description`, `quantity`, `parentId`, `locationId`, `manufacturer`, `modelNumber`, `entityTypeId`, `tagIds`, `insured`, `archived`, `assetId` and `syncChildEntityLocations`/`syncChildItemsLocations`. Use `homebox_create_item_full` when purchase, serial, notes or custom fields are needed.
- `parentId` is containment and `locationId` is the separate location override. With no parent, Homebox makes `locationId` the parent location. With an item parent, it stores the override. A different location parent is rejected.
- `homebox_patch_item` and `homebox_patch_entity` require at least one mutation and accept only `entityTypeId`, `parentId`, `locationId`, `quantity` and `tagIds`.
- `homebox_update_item` reads the current entity, merges `patch`, preserves fields/tags and converts `parent` to `parentId`, then PUTs a full payload because partial PUT can drop fields.
- Homebox purchase, serial, notes and custom-field updates require `homebox_update_item` GET-merge-PUT. Never send these fields through PATCH.
- Homebox `assetId` may be auto-generated. External order IDs such as AliExpress `AE-*` should usually be stored in `notes` or custom fields unless overwriting `assetId` is known to work.

## Tests

```powershell
npm run build
npm test
```

Real read-only E2E with HomeboxAiHelper credentials:

```powershell
$env:HOMEBOX_E2E = "1"
$env:HOMEBOX_TEST_ACCESS_FILE = "C:\__program\HomeboxAiHelper\.test-access"
npm run test:e2e
```

Write E2E runs only with an explicit destructive flag, creates uniquely named test data, and deletes it afterwards. Use a dedicated test account:

```powershell
$env:HOMEBOX_E2E_DESTRUCTIVE = "1"
npm run test:e2e
```

The same `HOMEBOX_E2E=1` run includes the real OAuth consent and PKCE flow.

Do not commit `.env`, `.test-access`, tokens, credentials, or captured request bodies containing secrets.

## License

This project is licensed under the GNU Affero General Public License v3.0 or later.

You may use, modify, host, and redistribute this software, including commercially, provided that you comply with the AGPL. In particular, if you modify this project and make it available to users over a network, you must offer those users access to the corresponding source code of your modified version.

See [LICENSE](LICENSE) for details.

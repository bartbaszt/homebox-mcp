# Agent Guide

How an MCP agent should connect to Homebox MCP, choose authentication and use tools safely. Tool-to-endpoint mapping lives in [API-COVERAGE.md](API-COVERAGE.md); end-user workflows live in [USER-GUIDE.md](USER-GUIDE.md).

## Choose A Connection

| Mode | Transport | Use when |
|---|---|---|
| OAuth connector | HTTP | The MCP client supports OAuth 2.1, for example ChatGPT Apps/Connectors. Multi-user. |
| MCP API token | HTTP | An agent or script has a static bearer token. Multi-user through Homebox sessions. |
| stdio | stdin/stdout | A local single-user harness launches the server as a child process. |

HTTP is the default transport. `--stdio` or `HOMEBOX_MCP_TRANSPORT=stdio` selects stdio. stdio has no HTTP listener, TLS, CORS or OAuth endpoints, so those settings are ignored there.

## Authentication

| Mode | Credential | Result |
|---|---|---|
| OAuth connector | OAuth access token from the connector flow | The Homebox session is bound to the grant. Tool-level `sessionKey` and raw `token` inputs are rejected. |
| HTTP, static MCP auth | `Authorization: Bearer <HOMEBOX_MCP_API_TOKEN>` | Call `homebox_login` and pass the returned `sessionKey`. |
| stdio | `HOMEBOX_TOKEN` (optional) | Pre-registered session named `default`. Tools work without `sessionKey`. |
| stdio without a token | none | Call `homebox_login` and pass the returned `sessionKey`. |

- Passwords are accepted only by `homebox_login` and `/oauth/authorize`, then discarded after Homebox token creation.
- Session keys stay in memory. Persisted OAuth data lives in `oauth-store.json` under `HOMEBOX_MCP_DATA_DIR` and contains Homebox tokens. Treat that directory as secret.
- Start with `homebox_status` to verify the target instance.
- Call `homebox_logout` when finished with an in-memory session. The server keeps at most 1000 sessions; when it is full, the least recently used session of the user with the most sessions ends. If a `sessionKey` stops working, log in again.

## Collections

- Tools act on the user's default collection unless `collectionId` is given. Get IDs from `homebox_list_collections`; `homebox_get_user_self` returns `defaultGroupId`.
- The server does not remember the choice. Pass `collectionId` on every call, including follow-ups with IDs that came from that collection.
- Pass `collectionId` explicitly to `homebox_delete_group` and `homebox_action_wipe_inventory`. Without it they delete or wipe the default collection.

## Tool Profiles

`HOMEBOX_MCP_TOOL_PROFILE` filters registered tools:

| Profile | Contains |
|---|---|
| `full` (default) | All tools |
| `core` | Read-only tools, auth and common inventory writes |
| `attachments` | Attachment/photo tools and auth |

`GET /health` reports the active profile. The complete list is in [API-COVERAGE.md](API-COVERAGE.md).

## Result Mode

`HOMEBOX_MCP_RESULT_MODE=structured` (default) returns short text plus `structuredContent`. `compatible` also renders structured data as JSON text for clients that ignore `structuredContent`; binary `base64`/`text` payloads are replaced with length metadata.

## Safety Controls

- `HOMEBOX_MCP_READ_ONLY=true` rejects every Homebox write at the client layer, except login and logout. Reads, tool discovery and logout still work. `/health` reports `readOnly`.
- `HOMEBOX_MCP_ALLOW_LOCAL_WRITES` controls `saveTo`/`saveDirectory` downloads. It defaults to the opposite of read-only. `/health` reports `allowLocalWrites`.
- `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` rejects `photoUrl`/`imageUrl`, notifier create, update and test, and group ZIP import. Use `filePath` or `base64` for photos. Do not retry a rejected URL. `/health` reports `allowExternalUrls`.
- Destructive tools require `confirm=true`: explicit deletes, duplicate-photo cleanup, inventory wipe, time-field zeroing, group-member removal, `homebox_replace_primary_photo` unless `deletePreviousPrimary=false`, `homebox_ensure_primary_photo` with `cleanupDuplicates=true`, and `homebox_api_request` with POST/PUT/PATCH/DELETE. The gate is independent of read-only mode.
- `HOMEBOX_MCP_IP_RATE_LIMIT_PER_MINUTE` and `HOMEBOX_MCP_PRINCIPAL_RATE_LIMIT_PER_MINUTE` limit HTTP requests per IP before auth and per principal after auth.

## Local Files

`HOMEBOX_MCP_LOCAL_FILE_ROOT` enables server-local file access. Without it, `filePath`, `saveTo` and `saveDirectory` are disabled.

- Photo and attachment uploads accept a public `imageUrl`/`photoUrl`, `base64` plus `fileName`, or `filePath` when the root is configured.
- Upload files one at a time. If a tool reports that Homebox did not store the file, repeat that upload.
- Attachment downloads accept `saveTo`/`saveDirectory` plus `fileName` when the root is configured. Saved files are created exclusively and never overwritten.
- Resolved paths stay beneath the root. Symlinks cannot expose OAuth data or TLS files, and sizes are bounded.
- Never point `HOMEBOX_MCP_LOCAL_FILE_ROOT` at `HOMEBOX_MCP_DATA_DIR` or another directory containing secrets.

## Update Rules

Full entity updates need a full payload:

1. GET the entity.
2. Merge changed fields into the current entity.
3. PUT the merged payload. `homebox_update_item` does this.

- Preserve existing `fields`; `fields: []` removes all custom fields.
- Convert the `parent` object from GET into `parentId`. Strip full `parent`, `entityType` and `tags` objects.
- Preserve tags via `tagIds`.
- `parentId` is containment; `locationId` is the separate v0.27 location override. With no parent, Homebox makes `locationId` the parent location. A different location parent is rejected.
- PATCH accepts only `entityTypeId`, `parentId`, `locationId`, `quantity` and `tagIds`.
- Purchase, serial, notes and custom-field changes need `homebox_update_item` (GET-merge-PUT), never PATCH.
- Use `purchaseTime` or `purchaseDate`. Homebox persists `purchaseDate`, so workflows emit it.
- Custom fields need `type` plus the matching value key (`textValue`/`numberValue`/`booleanValue`). Workflows emit `type:"text"` and serialize non-string values as text because Homebox PUT returns 500 for number and boolean types.
- `homebox_create_item` accepts only basic item fields. Use `homebox_create_item_full` when purchase, serial, notes or custom fields are needed.
- `homebox_create_item_full` is not idempotent. When its result contains `errors`, the item exists: finish it by `itemId` with `homebox_update_item` or `homebox_ensure_primary_photo`, never create it again.
- Homebox ignores `isLocation` on create. Only the `entityTypeId` of a location type makes a location; `homebox_create_location` sets it.
- Homebox `assetId` may be auto-generated. Store external order IDs in `notes` or custom fields unless overwriting `assetId` is explicitly intended.

## Recommended Item Workflow

1. Resolve the location with `homebox_resolve_location` or `homebox_find_or_create_location`.
2. Resolve or create tags with `homebox_resolve_tags`.
3. Create the entity with stable fields: `name`, `description`, `quantity`, `parentId`, `tagIds`.
4. Update purchase and descriptive fields with `homebox_update_item` (GET-merge-PUT), never PATCH.
5. Upload the primary photo.
6. Verify with `homebox_get_entity`.

For bulk imports prefer `homebox_import_items_bulk` or `homebox_upsert_items_bulk` over manual orchestration. Pass `externalAssetId` for every product when the source has one: products that share only an order ID are told apart by name. Check `warnings` in the result: it lists tags and locations that were not found and therefore not set, and existing items of the same name that were not updated because the entry lacks their identifier. A repeated import adds `labels` to the current tags; use `tagMode: "replace"` only when the user wants the other tags removed.

## Further Reading

- [API Coverage](API-COVERAGE.md): named MCP tools mapped to Homebox endpoints.
- [User Guide](USER-GUIDE.md): workflows for people.
- [stdio](STDIO.md): local transport and client configuration.
- [Deployment](DEPLOYMENT.md): HTTP server, OAuth and ChatGPT setup.

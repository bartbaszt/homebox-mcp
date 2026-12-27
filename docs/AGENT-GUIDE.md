# Agent Guide

How an MCP agent should connect to Homebox MCP, choose authentication and use tools safely. Tool-to-endpoint mapping lives in [API-COVERAGE.md](API-COVERAGE.md); end-user workflows live in [USER-GUIDE.md](USER-GUIDE.md).

## Choose A Connection

| Mode | Transport | Use when |
|---|---|---|
| OAuth connector | HTTP | The MCP client supports OAuth 2.1, for example ChatGPT Apps/Connectors. Multi-user. |
| MCP API token | HTTP | An agent or script has a static bearer token. Multi-user through Homebox sessions. |
| stdio | stdin/stdout | A local single-user harness launches the server as a child process. |

HTTP is the default transport. `--stdio` or `HOMEBOX_MCP_TRANSPORT=stdio` selects stdio. stdio has no HTTP listener, TLS, CORS or OAuth endpoints, so those settings have no effect there. An invalid value still stops the start.

## Authentication

| Mode | Credential | Result |
|---|---|---|
| OAuth connector | OAuth access token from the connector flow | The Homebox session is bound to the grant. The tools have no `sessionKey` and `token` inputs and reject them. |
| HTTP, static MCP auth | `Authorization: Bearer <HOMEBOX_MCP_API_TOKEN>` | Call `homebox_login` and pass the returned `sessionKey`. |
| stdio | `HOMEBOX_TOKEN` (optional) | Pre-registered session named `default`. Tools work without `sessionKey`. |
| stdio without a token | none | Call `homebox_login` and pass the returned `sessionKey`. |

- Passwords are accepted only by `homebox_login` and `/oauth/authorize`, then discarded after Homebox token creation.
- Session keys stay in memory. Persisted OAuth data lives in `oauth-store.json` under `HOMEBOX_MCP_DATA_DIR` and contains Homebox tokens. Treat that directory as secret.
- Call `homebox_logout` when finished with an in-memory session. The server keeps at most 1000 sessions; when it is full, the least recently used session of the user with the most sessions ends. If a `sessionKey` stops working, log in again.

## Collections

- Tools act on the user's default collection unless `collectionId` is given. Get IDs from `homebox_list_collections`, which marks the default one with `isDefault`.
- The server does not remember the choice. Pass `collectionId` on every call, including follow-ups with IDs that came from that collection.
- Pass `collectionId` explicitly to `homebox_delete_collection` and `homebox_wipe_inventory`. Without it they delete or wipe the default collection.

## Tool Profiles

`HOMEBOX_MCP_TOOL_PROFILE` selects the tools the server offers:

| Profile | Tools | Contains |
|---|---|---|
| `standard` (default) | 25 | Everyday work with items, locations, tags, custom fields, attachments, maintenance and statistics |
| `extended` | 42 | `standard` plus location tree, tag edits, duplicates, CSV, barcode lookup, creating from templates, bulk actions and `homebox_api_request` |
| `full` | 91 | `extended` plus collections, members, backup, accounts, templates and types, notifiers and labels |
| `attachments` | 12 | Attachment, photo and session tools |
| `none` | 0 | Only the tools in `HOMEBOX_MCP_TOOLS_INCLUDE` |

- `HOMEBOX_MCP_TOOLS_INCLUDE` and `HOMEBOX_MCP_TOOLS_EXCLUDE` add and remove tool names or `group:<name>`. Exclude wins over include, and the safety switches below win over both.
- When a task needs a tool that is not in your list, do not look for a way around it, also not with `homebox_api_request`. The server instructions name the groups that are not enabled; tell the user which one the operator would have to enable.
- `GET /health` reports the active profile. The complete list with groups is in [API-COVERAGE.md](API-COVERAGE.md#tools-by-group).

## Result Mode

`HOMEBOX_MCP_RESULT_MODE=structured` (default) returns short text plus `structuredContent`. `compatible` also renders structured data as JSON text for clients that ignore `structuredContent`; binary `base64`/`text` payloads are replaced with length metadata.

## Safety Controls

- `HOMEBOX_MCP_READ_ONLY=true` rejects every Homebox write at the client layer, except login and logout. Tools and inputs that only write are not offered. `/health` reports `readOnly`.
- `HOMEBOX_MCP_ALLOW_LOCAL_WRITES` controls `saveTo`/`saveDirectory` downloads. It defaults to the opposite of read-only. `/health` reports `allowLocalWrites`.
- `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false` rejects everything that removes data: deletes, the CSV import (it can replace whole items), inventory wipe and time-field zeroing, also through `homebox_api_request`. The tools for it are not offered. Adding and editing still work. `/health` reports `allowDestructive`.
- `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` rejects `photoUrl`/`imageUrl`, external link attachments and their download, notifier create, update and test, and collection ZIP import. Use `filePath` or `base64` for photos. Do not retry a rejected URL. `/health` reports `allowExternalUrls`.
- Destructive tools require `confirm=true`: explicit deletes, duplicate-photo cleanup, CSV import, inventory wipe, time-field zeroing, member removal, and `homebox_api_request` with POST/PUT/PATCH/DELETE. Set it only when the user asked for this change. The gate is independent of the switches above.
- `HOMEBOX_MCP_IP_RATE_LIMIT_PER_MINUTE` and `HOMEBOX_MCP_PRINCIPAL_RATE_LIMIT_PER_MINUTE` limit HTTP requests per IP before auth and per principal after auth.

## Local Files

`HOMEBOX_MCP_LOCAL_FILE_ROOT` enables server-local file access. Without it, `filePath`, `saveTo` and `saveDirectory` are disabled.

- `homebox_upload_attachment` and `homebox_set_primary_photo` accept `base64` plus `fileName`, or `filePath` when the root is configured. `homebox_set_primary_photo` also accepts a public `imageUrl` or the `attachmentId` of a photo that is already attached.
- Upload files one at a time. If a tool reports that Homebox did not store the file, repeat that upload.
- Attachment downloads accept `saveTo`, or `saveDirectory` with an optional `fileName`, when the root is configured. Saved files are created exclusively and never overwritten.
- Resolved paths stay beneath the root. Symlinks cannot expose OAuth data or TLS files, and sizes are bounded.
- Never point `HOMEBOX_MCP_LOCAL_FILE_ROOT` at `HOMEBOX_MCP_DATA_DIR` or another directory containing secrets.

## Update Rules

- Pass only the fields that should change. The update tools read the current object, merge the change and send the full object back.
- In `homebox_update_item`, an empty string clears a text or a date, `tagIds` replaces all tags, and `customFields` changes only the named fields; `null` removes one.
- Do not update the same object twice at the same time: each update sends the full object, so the later one can undo the earlier one.
- `parentId` is containment; `locationId` is the separate v0.27 location override for an item inside another item. In `homebox_create_item` without `parentId`, `locationId` is simply the location.
- `homebox_create_item` is not idempotent. When its result contains `errors`, the item exists: finish it by `itemId` with `homebox_update_item` or `homebox_set_primary_photo`, never create it again.
- `homebox_set_primary_photo` never deletes the previous photo. Delete the IDs in `previousPrimaryAttachmentIds` only when the user wants the old photo gone.
- Unknown parameters are rejected, so a misspelled field cannot be lost silently.
- Homebox `assetId` may be auto-generated. Store external order IDs in `orderId`, `externalAssetId` or custom fields unless overwriting `assetId` is explicitly intended.

For `homebox_api_request` you have to follow the Homebox rules yourself:

- PUT replaces the whole object. GET it first, merge, then PUT.
- Preserve existing `fields`; `fields: []` removes all custom fields. Each field needs `type` plus the matching value key (`textValue`/`numberValue`/`booleanValue`).
- Convert the `parent` object from GET into `parentId`. Strip full `parent`, `entityType` and `tags` objects, and preserve tags via `tagIds`.
- PATCH accepts only `entityTypeId`, `parentId`, `locationId`, `quantity` and `tagIds`.
- Homebox ignores `isLocation` on create. Only the `entityTypeId` of a location type makes a location.

## Recommended Item Workflow

1. Search first with `homebox_list_items` when the item may already exist.
2. Create one new item with `homebox_create_item`. It accepts the location as `locationName` and tags as `labels`, all details, custom fields and `photoUrl` in one call.
3. Check `warnings` and `errors` in the result.

For several items use `homebox_upsert_items_bulk`. Pass `externalAssetId` for every product when the source has one: products that share only an order ID are told apart by name. Check `warnings` in the result: it lists tags and locations that were not found and therefore not set, and existing items of the same name that were not updated because the entry lacks their identifier. A repeated import adds `labels` to the current tags; use `tagMode: "replace"` only when the user wants the other tags removed.

## Further Reading

- [API Coverage](API-COVERAGE.md): named MCP tools mapped to Homebox endpoints.
- [User Guide](USER-GUIDE.md): workflows for people.
- [stdio](STDIO.md): local transport and client configuration.
- [Deployment](DEPLOYMENT.md): HTTP server, OAuth and ChatGPT setup.

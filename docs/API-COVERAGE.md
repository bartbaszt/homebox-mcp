# API Coverage

Targets **Homebox v0.27.1** (Entity API). The legacy `/v1/items/*` and `/v1/locations/*` endpoints were removed in v0.26.0; this server only uses the unified `/api/v1/entities/*` API.

The server has 91 tools. `HOMEBOX_MCP_TOOL_PROFILE` decides how many of them it offers: `standard` (default, 25), `extended` (42), `full` (91), `attachments` (12) or `none`. How to choose and adjust a profile: [Tool Profiles](USER-GUIDE.md#tool-profiles). Tool names of version 0.5 and their replacements are in the [changelog](../CHANGELOG.md).

## MCP Authentication

- MCP OAuth endpoints for ChatGPT connector login: `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`.

When `HOMEBOX_MCP_DATA_DIR` is configured, OAuth dynamic client registrations, authorization codes, access tokens, refresh tokens and mapped Homebox sessions are persisted to `oauth-store.json` in that directory. Raw OAuth token strings are not stored, only their hashes; mapped Homebox sessions still contain Homebox tokens and must be treated as secrets.

OAuth refresh tokens are single-use, but rotation is committed only after Homebox actually returns a refreshed session. `beginRefreshTokenRotation` locks the token while the Homebox call is in flight, so a concurrent request with the same refresh token is rejected with `invalid_grant`; the old token is deleted in the same atomic mutation that stores the new pair. If Homebox gives no clear answer (timeout, network error, any status other than 401, or a page without a token) the old refresh token stays valid and `POST /oauth/token` answers `503 temporarily_unavailable` with `Retry-After`, so the connector can simply retry. If Homebox rejects the session itself (401) the whole grant is revoked and the response is `400 invalid_grant`, which requires re-authorization.

`POST /oauth/revoke` (RFC 7009) takes `client_id` and an access or refresh `token` and drops the whole grant. An unknown token is answered with `200`, a token of another client with `400 invalid_grant`.

When an MCP request is authenticated by OAuth, the connection's OAuth session is used. The tools have no `sessionKey` and `token` inputs then and reject them, and the four tools of the group `session` are not offered.

The Streamable HTTP endpoint is stateless and accepts only `POST`; an authenticated `GET` or `DELETE` gets `405`.

The legacy SSE transport authenticates both the stream (`GET /mcp/sse`) and every message post (`POST /mcp/messages`); an expired or revoked access token is rejected on each post, and the post must belong to the same principal that opened the stream. The Homebox session is held by reference, so a refresh-token rotation is picked up by an already open stream instead of leaving it pinned to the old Homebox token. Open streams are additionally re-checked once a minute and closed when the OAuth grant no longer has any live token.

## Collection Scope

Every tool that works on collection data accepts an optional `collectionId` and sends it as the `X-Tenant` header on all its Homebox requests. Without it, Homebox uses the user's default collection. This includes the tools that change, delete or share a collection: they act on the selected one. The groups `session`, `account` and `server`, `homebox_list_collections`, `homebox_create_collection`, `homebox_accept_collection_invitation`, `homebox_search_from_barcode` and `homebox_create_qr_code` do not depend on a collection and do not accept it. The `homebox://attachments/{entityId}/{attachmentId}` resource reads the default collection only.

The Homebox API calls a collection a group.

## Tools By Group

The heading of each group has the name for `HOMEBOX_MCP_TOOLS_INCLUDE` and `HOMEBOX_MCP_TOOLS_EXCLUDE`, for example `group:templates`. The column Profile is the smallest profile with the tool: `extended` also contains `standard`, and `full` contains everything. Endpoints are relative to `/api/v1`.

Marks:

- **R**: still offered with `HOMEBOX_MCP_READ_ONLY=true`.
- **D**: removes data or replaces whole records. Requires `confirm=true` and is not offered with `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false`.
- **U**: not offered with `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false`.

### Group `session`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_login` | `standard` | R | `POST /users/login`, then `GET /users/self` to learn which user owns the session |
| `homebox_logout` | `standard` | R | none; removes the in-memory session |
| `homebox_register_token` | `full` | R | `GET /users/self` checks a Homebox token or API key, which then becomes a session |
| `homebox_refresh_session` | `full` | R | `GET /users/refresh` |

The `attachments` profile contains all four.

### Group `items`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_items` | `standard` | R | `GET /entities`; with `assetId` `GET /assets/{assetId}` |
| `homebox_get_item` | `standard` | R | `GET /entities/{id}` |
| `homebox_create_item` | `standard` | | `POST /entities`, then GET and `PUT /entities/{id}` for the details, then the photo |
| `homebox_update_item` | `standard` | | GET, merge and `PUT /entities/{id}` |
| `homebox_delete_item` | `standard` | D | `DELETE /entities/{id}` |
| `homebox_upsert_items_bulk` | `standard` | | search with `GET /entities`, then create or update as above for every entry |
| `homebox_list_custom_fields` | `standard` | R | `GET /entities/fields`; with `field` `GET /entities/fields/values?field=<name>` |
| `homebox_get_item_path` | `extended` | R | `GET /entities/{id}/path` |
| `homebox_duplicate_item` | `extended` | | `POST /entities/{id}/duplicate` |
| `homebox_search_from_barcode` | `extended` | R | `GET /products/search-from-barcode?productEAN=<barcode>`; Homebox asks public product databases |

- `homebox_list_items` searches with `q` in names, descriptions, serial and model numbers, manufacturers, notes, purchase sources, tag names and custom field values. Every word must match; double quotes match an exact phrase. `parentIds` finds only direct contents. Homebox returns every match unless `pageSize` is set.
- Homebox stores only `name`, `description`, `quantity`, `parentId`, `locationId`, `manufacturer`, `modelNumber`, `entityTypeId` and `tagIds` on create and silently drops everything else. `homebox_create_item` therefore saves the other fields with a second request. If a step fails after the item exists, the result contains `itemId` and `errors[]` with the failed `stage` (`details` or `photo`); finish that item instead of calling the tool again.
- `homebox_update_item` accepts `name`, `description`, `quantity`, `insured`, `archived`, `assetId`, `serialNumber`, `modelNumber`, `manufacturer`, `lifetimeWarranty`, `warrantyExpires`, `warrantyDetails`, `purchaseTime` or `purchaseDate`, `purchaseFrom`, `purchasePrice`, `soldTime` or `soldDate`, `soldTo`, `soldPrice`, `soldNotes`, `notes`, `parentId`, `locationId`, `entityTypeId`, `tagIds`, `customFields` and `syncChildEntityLocations` in `patch`. Homebox ignores `purchaseTime` and `soldTime`, so they are sent as `purchaseDate` and `soldDate`.
- `customFields` is an object of names and values. New fields get `type:"text"`; an existing number or boolean field keeps its type when the value fits. `null` removes a field in `homebox_update_item`.
- `parentId` is containment (location or item). `locationId` is a separate v0.27 location override: with no parent it becomes the parent location, with an item parent it records where the item lives, and a different location parent is rejected. GET returns `locationId` only for an explicit override. `homebox_update_item` clears an existing override when `parentId` changes unless the same patch also supplies `locationId`.
- `homebox_upsert_items_bulk` matches by `externalAssetId`, then `orderId` together with `name`, then `name` alone. An item that carries a different external asset ID or order ID is never matched by a weaker key, and one that carries any of them is matched by name only if the entry shares one; otherwise the entry creates a new item with a warning. All pages of the search results are read. An entry that repeats an earlier entry of the same call is reported in `errors` and not written. `tagMode` decides whether `labels` are added to the tags of an updated item (`merge`, default) or replace them. With `replace`, an empty list removes all tags, and labels that all do not exist leave the tags as they are, with a warning. Tags and locations that were not found are reported in `warnings`.
- `externalSource`, `externalAssetId`, `orderId`, `sourceUrls` and `photoUrl` are saved in the custom fields `External Source`, `External Asset ID`, `Order ID`, `Source URL` and `Photo URL`.

### Group `locations`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_locations` | `standard` | R | `GET /entities?isLocation=true` with `q`, `parentIds`, `tags`, `includeArchived`; all pages unless `pageSize` is set |
| `homebox_create_location` | `standard` | | `POST /entities` with the default location `entityTypeId` unless one is given; Homebox ignores `isLocation` on create |
| `homebox_update_location` | `standard` | | GET, merge and `PUT /entities/{id}` |
| `homebox_delete_location` | `standard` | D | `DELETE /entities/{id}`; the direct contents are kept without a parent |
| `homebox_resolve_location` | `extended` | R | `GET /entities?isLocation=true`; with `createMissing` also `POST /entities` |
| `homebox_list_location_tree` | `extended` | R | `GET /entities/tree` with optional `withItems` |

### Group `tags`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_tags` | `standard` | R | `GET /tags` |
| `homebox_resolve_tags` | `standard` | R | `GET /tags`; with `createMissing` also `POST /tags`. Exact match first, then without letter case |
| `homebox_update_tag` | `extended` | | GET, merge and `PUT /tags/{id}` |
| `homebox_delete_tag` | `extended` | D | `DELETE /tags/{id}`; child tags become top tags |

### Group `attachments`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_upload_attachment` | `standard` | | `POST /entities/{id}/attachments`, multipart `file` from base64 or a streamed `filePath` |
| `homebox_download_attachment` | `standard` | R | `GET /entities/{id}/attachments/{attachmentId}`; `saveTo` or `saveDirectory` writes to disk instead of returning base64 |
| `homebox_delete_attachment` | `standard` | D | GET to check the item, then `DELETE /entities/{id}/attachments/{attachmentId}` |
| `homebox_set_primary_photo` | `standard` | | upload if needed, then `PUT /entities/{id}/attachments/{attachmentId}` with `primary: true` |
| `homebox_create_external_attachment` | `extended` | U | `POST /entities/{id}/attachments/external`, an HTTP(S) link without a stored file |
| `homebox_update_attachment` | `extended` | | GET, merge and `PUT /entities/{id}/attachments/{attachmentId}` |
| `homebox_cleanup_duplicate_photos` | `extended` | D | compares downloads, then `DELETE` for each confirmed copy |
| `homebox_list_attachments` | `full` | R | `GET /entities/{id}`, only its attachments |

The `attachments` profile contains all eight.

- `homebox_set_primary_photo` takes exactly one of `attachmentId`, `imageUrl`, `filePath` or `base64` with `fileName`. A new image is compared by SHA-256 with the photos of the item and reused when it is already there. The tool never deletes a photo; `previousPrimaryAttachmentIds` names the ones that were primary before.
- `homebox_cleanup_duplicate_photos` narrows candidates by title and MIME type and deletes only copies with the same SHA-256. It always keeps one of each; `keepPrimary=true` (default) prefers the primary photo. `failedAttachmentIds` names copies that Homebox did not delete.
- Homebox answers the download of an external link with a redirect to the linked address, and `homebox_download_attachment` returns the content from there. With `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` it returns an error instead. Redirects for stored files are followed in both cases.
- `filePath`, `saveTo` and `saveDirectory` work only when the operator configures `HOMEBOX_MCP_LOCAL_FILE_ROOT`. Resolved paths are confined beneath that root. Never configure the OAuth `HOMEBOX_MCP_DATA_DIR`, or any directory containing secrets, as the local-file root.

### Group `maintenance`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_maintenance` | `standard` | R | `GET /maintenance?status=<scheduled\|completed\|both>`; with `itemId` `GET /entities/{id}/maintenance` |
| `homebox_create_maintenance_entry` | `standard` | | `POST /entities/{id}/maintenance` |
| `homebox_update_maintenance_entry` | `standard` | | reads the entry from `GET /maintenance`, merges, `PUT /maintenance/{id}` |
| `homebox_delete_maintenance_entry` | `standard` | D | `DELETE /maintenance/{id}` |

### Group `statistics`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_get_statistics` | `standard` | R | `GET /groups/statistics`; `by=location` `/locations`, `by=tag` `/tags`, `by=purchase_price` `/purchase-price` with `start` and `end` |

How Homebox v0.27.1 counts:

- The total value is the sum of price times quantity and leaves out archived items.
- The values by location and by tag ignore the quantity and include archived items. A location counts only the items directly in it.
- `by=purchase_price` uses the day when an item was added to Homebox, not the purchase date. It covers the last month when no dates are given, and items added on the day `end` are not counted.

### Group `csv`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_export_inventory_csv` | `extended` | R | `GET /entities/export`; `report=bill_of_materials` `GET /reporting/bill-of-materials` |
| `homebox_import_inventory_csv` | `extended` | D | `POST /entities/import`, multipart `csv` from base64 |

A row whose `HB.import_ref` belongs to an existing item replaces that whole item. Homebox clears everything that has no column in the file: tags, custom fields, notes and the other values.

### Group `entity-types`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_entity_types` | `extended` | R | `GET /entity-types` |
| `homebox_create_entity_type` | `full` | | `POST /entity-types` |
| `homebox_update_entity_type` | `full` | | reads the type from `GET /entity-types`, merges, `PUT /entity-types/{id}` |
| `homebox_delete_entity_type` | `full` | D | `DELETE /entity-types/{id}`; fails while items or locations use the type |

### Group `templates`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_templates` | `extended` | R | `GET /templates` |
| `homebox_create_item_from_template` | `extended` | | `POST /templates/{id}/create-item` |
| `homebox_get_template` | `full` | R | `GET /templates/{id}` |
| `homebox_create_template` | `full` | | `POST /templates` |
| `homebox_update_template` | `full` | | GET, merge and `PUT /templates/{id}` |
| `homebox_delete_template` | `full` | D | `DELETE /templates/{id}` |

### Group `actions`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_run_inventory_action` | `extended` | | `POST /actions/create-missing-thumbnails`, `/ensure-asset-ids` or `/ensure-import-refs` |
| `homebox_wipe_inventory` | `full` | D | `POST /actions/wipe-inventory` with `wipeTags`, `wipeLocations`, `wipeMaintenance` |
| `homebox_zero_item_time_fields` | `full` | D | `POST /actions/zero-item-time-fields` |

Homebox v0.27.1 deletes every item and every location on a wipe, whatever `wipeLocations` says.

`POST /actions/set-primary-photos` has no tool on purpose. Homebox v0.27.1 also marks a photo on items that already have a primary one, so they end up with two. `homebox_set_primary_photo` repairs such an item.

### Group `collections`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_collections` | `standard` | R | `GET /groups/all` and `GET /users/self`, which has the default collection (`isDefault`) |
| `homebox_create_collection` | `full` | | `POST /groups` |
| `homebox_update_collection` | `full` | | GET, merge and `PUT /groups` |
| `homebox_delete_collection` | `full` | D | `DELETE /groups` |

### Group `members`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_collection_members` | `full` | R | `GET /groups/members` |
| `homebox_remove_collection_member` | `full` | D | `DELETE /groups/members/{userId}` |
| `homebox_list_collection_invitations` | `full` | R | `GET /groups/invitations` |
| `homebox_create_collection_invitation` | `full` | | `POST /groups/invitations` |
| `homebox_accept_collection_invitation` | `full` | | `POST /groups/invitations/{token}` |
| `homebox_delete_collection_invitation` | `full` | D | `DELETE /groups/invitations/{id}` |

In v0.27, changing or deleting a collection, removing members and creating or deleting invitations require the owner role; members receive 403.

### Group `backup`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_collection_exports` | `full` | R | `GET /group/exports`, with the status of each export |
| `homebox_start_collection_export` | `full` | | `POST /group/exports` |
| `homebox_download_collection_export` | `full` | R | `GET /group/exports/{id}/download`, a ZIP as base64 |
| `homebox_delete_collection_export` | `full` | D | `DELETE /group/exports/{id}` |
| `homebox_import_collection_zip` | `full` | U | `POST /group/import`, multipart `file` from base64; the receiving collection must be empty |

### Group `notifiers`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_list_notifiers` | `full` | R | `GET /notifiers` |
| `homebox_create_notifier` | `full` | U | `POST /notifiers` |
| `homebox_test_notifier` | `full` | U | `POST /notifiers/test?url=<url>` |
| `homebox_update_notifier` | `full` | U | reads the notifier from `GET /notifiers`, merges, `PUT /notifiers/{id}` |
| `homebox_delete_notifier` | `full` | D | `DELETE /notifiers/{id}` |

### Group `account`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_get_user_self` | `full` | R | `GET /users/self` |
| `homebox_update_user_self` | `full` | | GET, merge and `PUT /users/self` |
| `homebox_delete_user_self` | `full` | D | `DELETE /users/self` |
| `homebox_get_user_settings` | `full` | R | `GET /users/self/settings` |
| `homebox_update_user_settings` | `full` | | GET, merge and `PUT /users/self/settings` |
| `homebox_change_password` | `full` | | `PUT /users/self/change-password` with `current` and `new` |
| `homebox_register_user` | `full` | | `POST /users/register`; local login must be enabled, optional invitation token |
| `homebox_forgot_password` | `full` | | `POST /users/forgot-password` |
| `homebox_reset_password` | `full` | | `POST /users/reset-password` |
| `homebox_revoke_token` | `full` | R | `POST /users/logout`; `homebox_logout` drops the local MCP session |
| `homebox_revoke_all_tokens` | `full` | R | `POST /users/logout/all`; also the current token, API keys are unaffected |
| `homebox_list_api_keys` | `full` | R | `GET /users/self/api-keys` |
| `homebox_create_api_key` | `full` | | `POST /users/self/api-keys` |
| `homebox_delete_api_key` | `full` | D | `DELETE /users/self/api-keys/{id}` |

API keys take on the access level of the creating user and are prefixed with `hb_`. Treat them as secrets.

### Group `labels`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_create_qr_code` | `full` | R | `GET /qrcode?data=<data>`, a JPEG image |
| `homebox_get_labelmaker_label` | `full` | R | `GET /labelmaker/{entity\|item\|location\|asset}/{id}`, a PNG label |

`print=true` sends the label to the printer of the Homebox server and returns plain text such as `Printed!`. Read-only mode blocks printing.

### Group `server`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_status` | `full` | R | `GET /status` |
| `homebox_list_currencies` | `full` | R | `GET /currencies` |

### Group `api`

| Tool | Profile | Marks | Homebox endpoint |
|---|---|---|---|
| `homebox_api_request` | `extended` | R | any relative `/api/v1/...` path with GET, POST, PUT, PATCH or DELETE |

It can mutate or delete data and is advertised with `destructiveHint:true`. POST, PUT, PATCH and DELETE require `confirm=true`. In read-only mode it accepts only GET, and with `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false` it has no DELETE. Prefer the named tools; the caller owns payload compatibility.

This tool reaches every endpoint, also those of tools that the profile leaves out. `HOMEBOX_MCP_TOOLS_EXCLUDE=api_request` removes it.

## Version-Specific Gaps

Some Homebox versions expose extra endpoints. Use `homebox_api_request` for those until verified and promoted to a named tool.

Not exposed as named MCP tools by design: `GET /ws/events` (websocket event stream), optional `POST /api/v1/telemetry` proxy, and OIDC browser redirect routes `GET /api/v1/users/login/oidc` and `/callback`.

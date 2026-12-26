# API Coverage

Targets **Homebox v0.27.1** (Entity API). The legacy `/v1/items/*` and `/v1/locations/*` endpoints were removed in v0.26.0; this server only uses the unified `/api/v1/entities/*` API.

## Authentication

- `homebox_login`: `POST /api/v1/users/login`, then `GET /api/v1/users/self` to learn which user owns the session.
- `homebox_refresh_session`: `GET /api/v1/users/refresh`.
- `homebox_logout_homebox`: `POST /api/v1/users/logout` (logs out token on Homebox; use `homebox_logout` to drop the local MCP session).
- `homebox_logout_all_homebox`: `POST /api/v1/users/logout/all` (revokes every session token for the user, including the current one; API keys unaffected).
- `homebox_register_user`: `POST /api/v1/users/register` (local login must be enabled; optional group token).
- `homebox_forgot_password`: `POST /api/v1/users/forgot-password`.
- `homebox_reset_password`: `POST /api/v1/users/reset-password`.
- `homebox_register_token`: check an existing Homebox token or API key with `GET /api/v1/users/self` and register it as a session.
- `homebox_logout`: remove an in-memory session.
- MCP OAuth endpoints for ChatGPT connector login: `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`.

When `HOMEBOX_MCP_DATA_DIR` is configured, OAuth dynamic client registrations, authorization codes, access tokens, refresh tokens and mapped Homebox sessions are persisted to `oauth-store.json` in that directory. Raw OAuth token strings are not stored, only their hashes; mapped Homebox sessions still contain Homebox tokens and must be treated as secrets.

OAuth refresh tokens are single-use, but rotation is committed only after Homebox actually returns a refreshed session. `beginRefreshTokenRotation` locks the token while the Homebox call is in flight, so a concurrent request with the same refresh token is rejected with `invalid_grant`; the old token is deleted in the same atomic mutation that stores the new pair. If Homebox gives no clear answer (timeout, network error, any status other than 401, or a page without a token) the old refresh token stays valid and `POST /oauth/token` answers `503 temporarily_unavailable` with `Retry-After`, so the connector can simply retry. If Homebox rejects the session itself (401) the whole grant is revoked and the response is `400 invalid_grant`, which requires re-authorization.

`POST /oauth/revoke` (RFC 7009) takes `client_id` and an access or refresh `token` and drops the whole grant. An unknown token is answered with `200`, a token of another client with `400 invalid_grant`.

When an MCP request is authenticated by OAuth, tool-level `sessionKey` and raw Homebox `token` inputs are rejected; the connection's OAuth session is used instead.

The Streamable HTTP endpoint is stateless and accepts only `POST`; an authenticated `GET` or `DELETE` gets `405`.

The legacy SSE transport authenticates both the stream (`GET /mcp/sse`) and every message post (`POST /mcp/messages`); an expired or revoked access token is rejected on each post, and the post must belong to the same principal that opened the stream. The Homebox session is held by reference, so a refresh-token rotation is picked up by an already open stream instead of leaving it pinned to the old Homebox token. Open streams are additionally re-checked once a minute and closed when the OAuth grant no longer has any live token.

## Instance

- `homebox_status`: `GET /api/v1/status`.
- `homebox_list_currencies`: `GET /api/v1/currencies`.
- `homebox_api_request`: low-level escape hatch for relative `/api/v1/...` paths with GET/POST/PUT/PATCH/DELETE. It can mutate or delete data and is advertised with `destructiveHint:true`; mutating methods require `confirm=true`. Prefer typed tools; caller owns payload compatibility.

## Collections / Groups (v0.27)

Every tool that works on collection data accepts an optional `collectionId` and sends it as the `X-Tenant` header on all its Homebox requests. Without it, Homebox uses the user's default collection. This includes the group tools below: update, delete, members and invitations act on the selected collection. Account tools, `homebox_list_collections`, `homebox_create_group`, `homebox_accept_group_invitation`, `homebox_list_currencies`, `homebox_search_from_barcode` and `homebox_create_qr_code` do not depend on a collection and do not accept it. The `homebox://attachments/{entityId}/{attachmentId}` resource reads the default collection only.

- `homebox_list_collections`: `GET /api/v1/groups/all`.
- `homebox_get_group`: `GET /api/v1/groups`.
- `homebox_update_group`: `PUT /api/v1/groups`.
- `homebox_create_group`: `POST /api/v1/groups`.
- `homebox_delete_group`: `DELETE /api/v1/groups`.
- `homebox_list_group_invitations`: `GET /api/v1/groups/invitations`.
- `homebox_create_group_invitation`: `POST /api/v1/groups/invitations`.
- `homebox_accept_group_invitation`: `POST /api/v1/groups/invitations/{id}`.
- `homebox_delete_group_invitation`: `DELETE /api/v1/groups/invitations/{id}`.
- `homebox_list_group_members`: `GET /api/v1/groups/members`.
- `homebox_remove_group_member`: `DELETE /api/v1/groups/members/{userId}`.

In v0.27, `PUT`/`DELETE /groups`, `DELETE /groups/members/{id}` and `POST`/`DELETE /groups/invitations` require the group owner role; members receive 403.

## Statistics (v0.27)

- `homebox_list_group_statistics`: `GET /api/v1/groups/statistics`.
- `homebox_list_location_statistics`: `GET /api/v1/groups/statistics/locations`.
- `homebox_list_purchase_price_statistics`: `GET /api/v1/groups/statistics/purchase-price`.
- `homebox_list_tag_statistics`: `GET /api/v1/groups/statistics/tags`.

## Group Export / Import ZIP (v0.27)

- `homebox_list_group_exports`: `GET /api/v1/group/exports`.
- `homebox_start_group_export`: `POST /api/v1/group/exports`.
- `homebox_get_group_export`: `GET /api/v1/group/exports/{id}`.
- `homebox_delete_group_export`: `DELETE /api/v1/group/exports/{id}`.
- `homebox_download_group_export_artifact`: `GET /api/v1/group/exports/{id}/download` (returns base64 ZIP).
- `homebox_import_group_zip`: `POST /api/v1/group/import` with multipart `file` from base64. Receiving collection must be empty.

## Reporting (v0.27)

- `homebox_bill_of_materials`: `GET /api/v1/reporting/bill-of-materials` (returns base64 and text).

## Actions (v0.27)

- `homebox_action_create_missing_thumbnails`: `POST /api/v1/actions/create-missing-thumbnails`.
- `homebox_action_ensure_asset_ids`: `POST /api/v1/actions/ensure-asset-ids`.
- `homebox_action_ensure_import_refs`: `POST /api/v1/actions/ensure-import-refs`.
- `homebox_action_set_primary_photos`: `POST /api/v1/actions/set-primary-photos`.
- `homebox_action_wipe_inventory`: `POST /api/v1/actions/wipe-inventory` (destructive; requires `confirm=true`; optional body: wipeLabels, wipeLocations, wipeMaintenance).
- `homebox_action_zero_item_time_fields`: `POST /api/v1/actions/zero-item-time-fields`.

## Items / Entities

Items and locations are unified as entities. Item tools (`homebox_list_items`, `homebox_get_item`, `homebox_create_item`, `homebox_update_item`, `homebox_put_item`, `homebox_patch_item`, `homebox_delete_item`) all route to `/api/v1/entities/*`.

- `homebox_list_items`: `GET /api/v1/entities` with pagination.
- `homebox_get_item`: `GET /api/v1/entities/{id}`.
- `homebox_create_item`: strict `POST /api/v1/entities` contract limited to these fields: `name`, `description`, `quantity`, `parentId`, `locationId`, `manufacturer`, `modelNumber`, `entityTypeId`, `tagIds`, `insured`, `archived`, `assetId`, `syncChildEntityLocations`/`syncChildItemsLocations`. Homebox drops `insured`, `archived`, `assetId` and the sync option on POST, so they are sent with a follow-up GET-merge-PUT. It does not accept purchase, serial, notes or custom fields; use `homebox_create_item_full` for those.
- `homebox_update_item`: GET-merge-`PUT /api/v1/entities/{id}`. Preserves fields/tags, converts `parent` to `parentId`.
- `homebox_put_item`: direct full `PUT /api/v1/entities/{id}`.
- `homebox_patch_item`: strict `PATCH /api/v1/entities/{id}` contract requiring at least one of `entityTypeId`, `parentId`, `locationId`, `quantity`, `tagIds`; all other fields are rejected.
- `homebox_delete_item`: `DELETE /api/v1/entities/{id}`.

`homebox_update_item` accepts a `patch` object. Supported v0.27 fields include `name`, `description`, `quantity`, `insured`, `archived`, `assetId`, `serialNumber`, `modelNumber`, `manufacturer`, `lifetimeWarranty`, `warrantyExpires`, `warrantyDetails`, `purchaseTime` (emitted as `purchaseDate`), `purchaseFrom`, `purchasePrice`, `soldTime` (emitted as `soldDate`), `soldTo`, `soldPrice`, `soldNotes`, `notes`, `parentId`, `locationId`, `entityTypeId`, `tagIds`, `fields`, `syncChildEntityLocations`.

Use `purchaseTime` (alias) or `purchaseDate` for the purchase date; workflows emit `purchaseDate` because Homebox ignores `purchaseTime` on POST/PUT/PATCH. Custom fields must include `type` plus the matching value key (`textValue`/`numberValue`/`booleanValue`); without `type`, PUT returns 500. Workflows emit `type:"text"` and serialize non-string values as text.

`parentId` is containment (location or item). `locationId` is a separate v0.27 location override: with no parent it becomes the parent location, with an item parent it records where the item lives, and a different location parent is rejected. GET returns `locationId` only for an explicit override; do not write an inherited location back. `homebox_update_item` clears an existing override when `parentId` changes unless the same patch also supplies `locationId`.

Purchase, serial, notes and custom-field updates require `homebox_update_item`, which GETs the current entity, merges the change and PUTs the full payload. Never send these fields through `homebox_patch_item` or `homebox_patch_entity`.

## Entities

- `homebox_list_entities`: `GET /api/v1/entities` with `q`, `page`, `pageSize`, `tags`, `parentIds`, `isLocation`, `filterChildren`, `negateTags`, `matchAllTags`, `entityTypeIds`, `orderBy`, `orderDirection`, `includeArchived`, `fields` and extra query parameters. `parentIds` matches by effective location (the resolved location), not only the direct parent. `q` searches names, descriptions, serial/model numbers, manufacturers, notes, purchase sources, tag names and custom field values; `#<assetId>` looks up an asset ID and double quotes match exact phrases.
- `homebox_create_entity`: `POST /api/v1/entities` with the body as given. Homebox stores only `name`, `description`, `quantity`, `parentId`, `locationId`, `manufacturer`, `modelNumber`, `entityTypeId` and `tagIds` on create.
- `homebox_export_entities`: `GET /api/v1/entities/export`, returns CSV as base64 and text.
- `homebox_import_entities`: `POST /api/v1/entities/import` with multipart `csv` from base64.
- `homebox_list_entity_field_names`: `GET /api/v1/entities/fields`.
- `homebox_list_entity_field_values`: `GET /api/v1/entities/fields/values?field=<name>`.
- `homebox_list_entities_tree`: `GET /api/v1/entities/tree` with optional `withItems`.
- `homebox_get_entity`: `GET /api/v1/entities/{id}`.
- `homebox_put_entity`: `PUT /api/v1/entities/{id}`.
- `homebox_patch_entity`: strict `PATCH /api/v1/entities/{id}` contract requiring at least one of `entityTypeId`, `parentId`, `locationId`, `quantity`, `tagIds`; all other fields are rejected.
- `homebox_delete_entity`: `DELETE /api/v1/entities/{id}`.
- `homebox_duplicate_entity`: `POST /api/v1/entities/{id}/duplicate`.
- `homebox_get_entity_path`: `GET /api/v1/entities/{id}/path`.

## Entity Attachments

- `homebox_list_entity_attachments`: reads attachments from `GET /api/v1/entities/{id}`.
- `homebox_upload_entity_attachment`: `POST /api/v1/entities/{id}/attachments` with multipart `file` from base64 or a streamed local `filePath`.
- `homebox_create_external_entity_attachment`: `POST /api/v1/entities/{id}/attachments/external` (HTTP(S) link attachments, no blob storage).
- `homebox_download_entity_attachment`: `GET /api/v1/entities/{id}/attachments/{attachmentId}`. Optional `saveTo` or `saveDirectory` writes beneath `HOMEBOX_MCP_LOCAL_FILE_ROOT` instead of returning base64; `fileName` names saveDirectory output.
- `homebox_update_entity_attachment`: `PUT /api/v1/entities/{id}/attachments/{attachmentId}`. Homebox clears omitted fields, so missing `title`, `type` and `primary` are filled with their current values.
- `homebox_delete_entity_attachment`: `DELETE /api/v1/entities/{id}/attachments/{attachmentId}`.

## Entity Maintenance

- `homebox_list_entity_maintenance`: `GET /api/v1/entities/{id}/maintenance` with optional `status`.
- `homebox_create_entity_maintenance`: `POST /api/v1/entities/{id}/maintenance`.

## Entity Types (v0.27)

- `homebox_list_entity_types`: `GET /api/v1/entity-types`.
- `homebox_create_entity_type`: `POST /api/v1/entity-types` (body: name, isLocation, icon, defaultTemplateId).
- `homebox_update_entity_type`: `PUT /api/v1/entity-types/{id}`.
- `homebox_delete_entity_type`: `DELETE /api/v1/entity-types/{id}` (fails if entities still use it).

## Entity Templates

- `homebox_list_entity_templates`: `GET /api/v1/templates`.
- `homebox_create_entity_template`: `POST /api/v1/templates`.
- `homebox_get_entity_template`: `GET /api/v1/templates/{id}`.
- `homebox_update_entity_template`: `PUT /api/v1/templates/{id}`.
- `homebox_delete_entity_template`: `DELETE /api/v1/templates/{id}`.
- `homebox_create_entity_from_template`: `POST /api/v1/templates/{id}/create-item`.

## Workflow Tools

- `homebox_resolve_tags`: resolves tag names from `labels` or `names`; exact match first, then case-insensitive match; optional creation via `POST /api/v1/tags`.
- `homebox_resolve_location`: lookup-focused location name/path resolver. Defaults to `createMissing=false`.
- `homebox_find_or_create_location`: location name/path resolver that creates missing path segments by default, with the default location entity type of the collection.
- `homebox_create_item_full`: resolves tags/location, stores external refs as custom fields, creates entity, optionally uploads a primary photo from public URL/base64. Photo upload uses the idempotent ensure path (reuses existing attachment by title or content hash) so retries do not create duplicate photos. If a step fails after the entity exists, the result contains `itemId` and `errors[]` with the failed `stage` (`details` or `photo`); finish that entity instead of calling the tool again.
- `homebox_upload_primary_photo_from_file`: uploads a new attachment and sets it as the primary entity photo. Always adds a new attachment — does NOT replace existing primary. Accepts `imageUrl`/`photoUrl` (direct image URL), opt-in `filePath`, or `base64` with `fileName`. Use `homebox_ensure_primary_photo` for idempotent set-primary, `homebox_replace_primary_photo` to delete previous primary.
- `homebox_replace_primary_photo`: uploads a new primary entity photo and deletes previous primary attachments by default (`deletePreviousPrimary` defaults to `true`). The previous photo is deleted only after the content of the new one is confirmed with SHA-256.
- `homebox_ensure_primary_photo`: idempotent primary photo setter. `dedupeMode` is `name-and-hash` (default: title narrows, SHA-256 confirms), `name` (title only), `hash` (all photos) or `none`; it only updates the primary flag on a match and uploads otherwise. `cleanupDuplicates=true` deletes other duplicate photo attachments, so the tool is advertised with `destructiveHint:true` and requires `confirm=true` for that option.
- `homebox_cleanup_duplicate_photos`: removes duplicate photo attachments for an entity, grouping by title+mimeType and always keeping one per group. `keepPrimary=true` prefers the current primary as keeper; `false` only disables that preference and still keeps one.
- `homebox_upsert_items_bulk`: creates or updates many entities; matches by `externalAssetId`, then `orderId` together with `name`, then `name` alone. An entity that carries a different external asset ID or order ID is never matched by a weaker key, and one that carries any of them is matched by name only if the entry shares one; otherwise the entry creates a new item with a warning. All pages of the search results are read. An entry that repeats an earlier entry of the same call is reported in `errors` and not written. `tagMode` decides whether `labels` are added to the tags of an updated item (`merge`, default) or replace them. Tags and locations that were not found are reported in `warnings`. Photo uploads use the idempotent ensure path.
- `homebox_import_items_bulk`: import-oriented alias for bulk upsert, useful for sources such as AliExpress orders.

Workflow entity fields include `name`, `description`, `quantity`, `purchaseTime`, `purchaseFrom`, `purchasePrice`, `manufacturer`, `modelNumber`, `serialNumber`, `notes`, `labels`, `externalAssetId`, `orderId`, `sourceUrls`, `photoUrl`, `parentId` (via `locationId`/`locationName`) and the separate v0.27 override `locationOverrideId` (sent as Homebox `locationId`).

Workflow `filePath` photo input, attachment upload `filePath` (streamed from disk), and download `saveTo`/`saveDirectory` are disabled unless the operator configures `HOMEBOX_MCP_LOCAL_FILE_ROOT`. Resolved paths are confined beneath that root. Never configure the OAuth `HOMEBOX_MCP_DATA_DIR`, or any directory containing secrets, as the local-file root.

## Locations, Tags, Fields

Locations are entities queried via `/api/v1/entities?isLocation=true`.

- `homebox_list_locations`: `GET /api/v1/entities?isLocation=true`.
- `homebox_create_location`: `POST /api/v1/entities` with the default location `entityTypeId` unless the body sets one. Homebox ignores `isLocation` on create.
- `homebox_update_location`: safe GET-merge-`PUT /api/v1/entities/{id}` preserving parent, tags and custom fields.
- `homebox_delete_location`: `DELETE /api/v1/entities/{id}`.
- `homebox_list_tags`: `GET /api/v1/tags`.
- `homebox_get_tag`: `GET /api/v1/tags/{id}` (v0.27).
- `homebox_update_tag`: `PUT /api/v1/tags/{id}` (v0.27; body may include name, color, icon, parentId).
- `homebox_delete_tag`: `DELETE /api/v1/tags/{id}` (v0.27).
- `homebox_list_custom_fields`: `GET /api/v1/entities/fields`.
- `homebox_list_custom_field_values`: `GET /api/v1/entities/fields/values?field=<name>`.

## Attachments (legacy item-named)

- `homebox_list_attachments`: reads attachments from `GET /api/v1/entities/{id}`.
- `homebox_download_attachment`: `GET /api/v1/entities/{id}/attachments/{attachmentId}`. Supports the same `saveTo`/`saveDirectory`/`fileName` options.
- `homebox_upload_attachment`: `POST /api/v1/entities/{id}/attachments` with multipart file from base64.
- `homebox_delete_attachment`: `DELETE /api/v1/entities/{id}/attachments/{attachmentId}`.
- `homebox_set_primary_attachment`: `PUT /api/v1/entities/{id}/attachments/{attachmentId}` with `{ primary: true, type: "photo" }` and the current title.

## Maintenance

- `homebox_list_maintenance`: `GET /api/v1/maintenance?status=<scheduled|completed|both>`. Defaults to `status=both`.
- `homebox_update_maintenance_entry`: `PUT /api/v1/maintenance/{id}`.
- `homebox_delete_maintenance_entry`: `DELETE /api/v1/maintenance/{id}`.

## Notifiers

- `homebox_list_notifiers`: `GET /api/v1/notifiers`.
- `homebox_create_notifier`: `POST /api/v1/notifiers`.
- `homebox_test_notifier`: `POST /api/v1/notifiers/test?url=<url>`.
- `homebox_update_notifier`: `PUT /api/v1/notifiers/{id}`.
- `homebox_delete_notifier`: `DELETE /api/v1/notifiers/{id}`.

## User (v0.27)

- `homebox_get_user_self`: `GET /api/v1/users/self`.
- `homebox_update_user_self`: `PUT /api/v1/users/self`.
- `homebox_delete_user_self`: `DELETE /api/v1/users/self` (destructive; requires `confirm=true`).
- `homebox_get_user_settings`: `GET /api/v1/users/self/settings`.
- `homebox_update_user_settings`: `PUT /api/v1/users/self/settings`.
- `homebox_change_password`: `PUT /api/v1/users/self/change-password`.

## API Keys (v0.27)

Static API keys take on the access level of the creating user and are prefixed with `hb_`. Treat as secrets.

- `homebox_list_api_keys`: `GET /api/v1/users/self/api-keys`.
- `homebox_create_api_key`: `POST /api/v1/users/self/api-keys`.
- `homebox_delete_api_key`: `DELETE /api/v1/users/self/api-keys/{id}`.

## Assets, Barcode, QR (v0.27)

- `homebox_get_asset_by_asset_id`: `GET /api/v1/assets/{assetId}` (asset ID, not entity UUID).
- `homebox_search_from_barcode`: `GET /api/v1/products/search-from-barcode?barcode=<barcode>` (uses configured barcode providers).
- `homebox_create_qr_code`: `GET /api/v1/qrcode?data=<data>` (returns a JPEG image).
- `homebox_get_labelmaker_label`: `GET /api/v1/labelmaker/{entity|item|location|asset}/{id}`. Returns a PNG label. `print=true` sends the label to the Homebox server's configured printer and returns plain text such as `Printed!`.

## Version-Specific Gaps

Some Homebox versions expose extra endpoints. Use `homebox_api_request` for those until verified and promoted to a named tool.

Not exposed as named MCP tools by design: `GET /ws/events` (websocket event stream), optional `POST /api/v1/telemetry` proxy, and OIDC browser redirect routes `GET /api/v1/users/login/oidc` and `/callback`.

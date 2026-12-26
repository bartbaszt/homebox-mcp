# User Guide

This guide is for MCP clients and agents using Homebox MCP. Homebox MCP is an unofficial third-party server and is not affiliated with Homebox.

## Connect And Authenticate

For ChatGPT-compatible OAuth connectors, connect to the public `/mcp` URL and complete the Homebox login form once. Later tool calls can omit `sessionKey`.

Server operators should set `HOMEBOX_MCP_DATA_DIR` to persist OAuth client registrations and tokens. Without it, restarting Homebox MCP invalidates existing ChatGPT connector tokens and requires reconnecting.

For the stdio transport in a local harness, the server may be started with `HOMEBOX_TOKEN`. That token is the default session, so tools can be called without `sessionKey`. Without `HOMEBOX_TOKEN`, use `homebox_login` as below. OAuth is HTTP-only.

For static MCP auth or local clients:

1. Call `homebox_status` to verify the target Homebox instance.
2. Call `homebox_login` with Homebox username/password.
3. Reuse returned `sessionKey` for later tool calls.
4. Call `homebox_logout` when done. If a `sessionKey` stops working, call `homebox_login` again.

`homebox_logout_all_homebox` revokes every Homebox session token for the user, including the current one; API keys are unaffected. It also ends the OAuth connections of the user, which then have to be authorized again.

Account recovery tools: `homebox_register_user`, `homebox_forgot_password` and `homebox_reset_password`. Local login must be enabled on Homebox for registration.

Raw Homebox tokens are accepted by most tools through `token`, but `sessionKey` or OAuth is preferred so tokens stay out of prompts.

When connected through MCP OAuth, do not pass `sessionKey` or raw `token`; those inputs are rejected and the OAuth-authorized Homebox session is used automatically.

## Choose A Collection

A Homebox user can belong to several collections (Homebox groups). Tools work on the user's default collection unless `collectionId` is given.

1. Call `homebox_list_collections` to get the collection IDs. `homebox_get_user_self` returns the default one as `defaultGroupId`.
2. Pass `collectionId` on every call for another collection, including follow-up calls that use item, location, tag or attachment IDs from it. Homebox does not find those IDs in a different collection.

```json
{
  "sessionKey": "session-123",
  "collectionId": "collection-uuid",
  "name": "Cordless drill",
  "locationName": "Garage/Shelf"
}
```

`homebox_delete_group` and `homebox_action_wipe_inventory` also act on the default collection when `collectionId` is missing. Always pass it for them.

A 403 error that names the collection means that the user is not a member of it, or that the action needs the owner role there.

## Choose Item Or Entity Tools

Since Homebox v0.26, items and locations share a single `/api/v1/entities/*` API. The item-named tools (`homebox_list_items`, `homebox_get_item`, `homebox_create_item`, `homebox_update_item`, `homebox_upload_attachment`) and entity-named tools (`homebox_list_entities`, `homebox_get_entity`, `homebox_create_entity`, `homebox_patch_entity`, `homebox_upload_entity_attachment`) all call `/api/v1/entities/*`. Use whichever family reads more naturally; both produce identical HTTP traffic.

Locations are entities queried with `?isLocation=true`. `parentId` is containment (a location or another item). In Homebox v0.27, `locationId` is a separate location override: with no parent it becomes the parent location, with an item parent it records where the item lives, and a different location parent is rejected. GET returns `locationId` only for an explicit override.

## Homebox UI Field Mapping

Use API field names in tool payloads.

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
| Location override | `locationId` |
| Tags / Tagi | `tagIds` |
| Primary photo / thumbnail | primary attachment or `imageId` |

Use `purchaseTime` (alias) or `purchaseDate` for the purchase date. Workflows emit `purchaseDate` because Homebox ignores `purchaseTime` on POST/PUT/PATCH. `soldTime` is the same kind of alias for the sale date `soldDate`. Homebox has no currency per item: it belongs to the collection (`homebox_update_group`). Purchase, serial, notes and custom-field updates require `homebox_update_item` GET-merge-PUT; never send them through PATCH.

`homebox_create_item_full` and `homebox_upsert_items_bulk` accept `customFields` as a simple `{ name: value }` object and translate it to Homebox `fields[]` with `type:"text"` and `textValue`. Non-string values are serialized as text because Homebox returns 500 when `PUT /entities/{id}` receives `type:"number"` or `type:"boolean"` fields (POST create accepts them). Fields without `type` also return 500, so always include `type` when constructing `fields` manually.

## Safe Entity Updates

`PUT /entities/{id}` requires a full entity payload. Use `homebox_update_item` for partial updates. It reads the current entity, merges `patch`, preserves custom fields/tags and converts `parent` to `parentId`, then sends a full PUT payload. `tagIds` in a patch replaces all tags of the item.

`homebox_create_item` is intentionally strict and accepts only these fields: `name`, `description`, `quantity`, `parentId`, `locationId`, `manufacturer`, `modelNumber`, `entityTypeId`, `tagIds`, `insured`, `archived`, `assetId` and `syncChildEntityLocations`/`syncChildItemsLocations`. Use `homebox_create_item_full` when purchase, serial, notes or custom fields are needed. Homebox drops `insured`, `archived`, `assetId` and the sync option on create, so the tool saves them with a second request. When only that request fails, the error names the created item: do not create it again, finish it with `homebox_update_item`.

`homebox_patch_item` and `homebox_patch_entity` require at least one mutation and accept only `entityTypeId`, `parentId`, `locationId`, `quantity` and `tagIds`. Use `homebox_update_item` for every broader change.

Supported `homebox_update_item.patch` fields for v0.27 entities include:

```text
name, description, quantity, insured, archived, assetId, serialNumber,
modelNumber, manufacturer, lifetimeWarranty, warrantyExpires,
warrantyDetails, purchaseTime, purchaseFrom, purchasePrice,
soldTime, soldTo, soldPrice, soldNotes, notes, parentId, locationId,
entityTypeId, tagIds, fields, syncChildEntityLocations
```

`homebox_update_item` example:

```json
{
  "sessionKey": "session-123",
  "itemId": "entity-uuid",
  "patch": {
    "purchaseTime": "2026-05-17",
    "purchaseFrom": "AliExpress",
    "purchasePrice": 12.34,
    "manufacturer": "Acme",
    "modelNumber": "D-42",
    "notes": "Imported from order AE-123"
  }
}
```

Homebox `assetId` may be auto-generated. Store external order IDs such as AliExpress `AE-*` in `notes` or custom fields unless overwriting `assetId` is intentional and verified.

## Recommended Purchase Import Workflow

For one item, prefer `homebox_create_item_full`.

For many items, prefer `homebox_import_items_bulk` or `homebox_upsert_items_bulk`.

Manual workflow when needed:

1. Resolve location by name with `homebox_resolve_location` or `homebox_find_or_create_location`.
2. Resolve or create tags with `homebox_resolve_tags`.
3. Create an entity with stable fields: `name`, `description`, `quantity`, `parentId`, `tagIds`.
4. Update purchase and detail fields with `homebox_update_item` (safe GET-merge-PUT): `purchasePrice`, `purchaseTime`, `purchaseFrom`, `manufacturer`, `modelNumber`, `notes`. Never PATCH these fields.
5. Upload the primary photo.
6. Verify final fields with `homebox_get_entity`.

## Create One Full Item

`homebox_create_item_full` resolves tags and location, stores external references as custom fields, creates the item, and can upload a primary photo from a public URL.

Homebox needs several requests for this. When a later request fails, the item already exists: the result then contains `itemId` and `errors` with the failed `stage`. Do not call the tool again for that item, because that creates a second one. Finish it with `homebox_update_item` (stage `details`) or `homebox_ensure_primary_photo` (stage `photo`).

Example:

```json
{
  "sessionKey": "session-123",
  "name": "Cordless drill",
  "description": "18V drill imported from AliExpress",
  "quantity": 1,
  "locationName": "Garage/Shelf",
  "createMissingLocation": true,
  "labels": ["Tools", "AliExpress"],
  "createMissingTags": true,
  "purchaseTime": "2026-05-17",
  "purchaseFrom": "AliExpress",
  "purchasePrice": 49.99,
  "manufacturer": "Acme",
  "modelNumber": "D-42",
  "serialNumber": "SN123",
  "notes": "Imported from order AE-123",
  "externalSource": "aliexpress",
  "externalAssetId": "AE-123:line-1",
  "orderId": "AE-123",
  "sourceUrls": ["https://example.com/order/AE-123"],
  "photoUrl": "https://example.com/photo.jpg"
}
```

Set `dryRun=true` to inspect the payload before writing.

Tags and locations that do not exist and are not created are listed in `warnings`. The item is saved without them.

Set `photoIsPrimary=false` to add the photo without replacing the current primary photo. Homebox itself makes the first photo of an item primary.

## Bulk Import Or Upsert Items

`homebox_import_items_bulk` and `homebox_upsert_items_bulk` create or update many items in one call. An entry updates an existing item when one of these keys matches, checked in this order:

1. `externalAssetId`.
2. `orderId` together with the same `name`.
3. `name`.

`dedupeBy` limits which keys are used. An item that already carries a different external asset ID or order ID is never matched by a weaker key, so products of one order and repeated purchases of the same product stay separate. Give every product its own `externalAssetId` when the source has one.

An item that has an external asset ID or order ID is matched only when the entry has at least one of the same identifiers. An entry without a matching identifier creates a new item, even when the name is the same, and `warnings` names the existing item if the entry lacks its identifier. To update that item, add its identifier to the entry or use `homebox_update_item` with its ID. Items without identifiers are matched by name, except archived ones.

An entry that repeats an earlier entry of the same call is reported in `errors` and not written. An `errors` entry with an `itemId` means that the item exists but the named `stage` failed. Repeating the same import with the default `dedupeBy` completes it. With `dedupeBy` limited to `externalAssetId` or `orderId`, finish an item that failed in stage `details` by its `itemId` instead: its identifiers were not saved, so a repeated import would create a second item.

Options of the call apply to every entry:

- `createMissingTags` (default `false`) and `createMissingLocation` (default `true`). An entry can override both. Tags and locations that were not found are listed in the `warnings` of the entry, also in a dry run.
- `locationId` or `locationName` for entries without their own location.
- `tagMode`: `merge` (default) adds `labels` to the current tags of an updated item, `replace` removes the other tags. An entry without `labels` keeps the tags in both modes.

Example:

```json
{
  "sessionKey": "session-123",
  "locationName": "Garage/Shelf",
  "createMissingLocation": true,
  "createMissingTags": true,
  "dedupeBy": ["externalAssetId", "orderId", "name"],
  "items": [
    {
      "name": "USB cable",
      "quantity": 2,
      "labels": ["AliExpress", "Electronics"],
      "purchaseTime": "2026-05-17",
      "purchaseFrom": "AliExpress",
      "purchasePrice": 3.99,
      "manufacturer": "Generic",
      "modelNumber": "USB-C-1M",
      "notes": "Imported from order AE-123",
      "externalSource": "aliexpress",
      "externalAssetId": "AE-123:line-1",
      "orderId": "AE-123",
      "sourceUrls": ["https://example.com/order/AE-123"],
      "photoUrl": "https://example.com/cable.jpg"
    }
  ]
}
```

The result reports created, updated, skipped and per-item errors. Use `dryRun=true` before large imports.

## Locations And Tags

Use `homebox_resolve_location` for lookup-only resolution. It defaults to `createMissing=false`.

Use `homebox_find_or_create_location` when missing path segments should be created. It defaults to `createMissing=true`.

Both location tools accept paths like `Garage/Shelf` or `Garage > Shelf`.

Use `homebox_resolve_tags` with `labels` or `names`. It dedupes names, prefers exact case matches, falls back to case-insensitive matches, and can create missing tags.

## Photos And Attachments

Workflow photo tools prefer public `imageUrl` or `photoUrl` values. Server-local `filePath` is disabled unless the operator explicitly configures `HOMEBOX_MCP_LOCAL_FILE_ROOT`. The server confines resolved paths beneath that root. Photo and attachment uploads stream from disk in bounded chunks; HEIC/HEIF photos are fully decoded and converted to JPEG in an isolated worker, with a decoded-pixel limit, concurrency limit and timeout. The same root lets attachment download tools stream saves with `saveTo` or `saveDirectory` to disk, so large files stay out of the model context. Never set this root to `HOMEBOX_MCP_DATA_DIR` or another directory containing OAuth data or secrets. Direct `base64` with `fileName` is the fallback. Photo uploads read from a private copy in the system temporary directory, so the root can be read-only. Downloads need a writable root: partial files stay in `.homebox-mcp-tmp/<instance>/` under it, and saved files must be on the same filesystem because publication uses hard links.

Use full-size product images for primary photos. Do not upload externally generated thumbnails as primary photos unless the user explicitly wants the small image.

## Read-Only Mode

Operators can set `HOMEBOX_MCP_READ_ONLY=true` to reject every Homebox write at the client layer. This includes create, update and delete tools, destructive actions, and `homebox_api_request`. Reads, tool discovery, login and logout still work. Boolean settings accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`; the server does not start with any other value, so a typo cannot leave read-only mode off. Check `GET /health` for the `readOnly` flag. This is defense in depth for demos and audits; it does not replace Homebox user permissions.

Local file saves are separate. `HOMEBOX_MCP_ALLOW_LOCAL_WRITES` controls `saveTo`/`saveDirectory` downloads beneath `HOMEBOX_MCP_LOCAL_FILE_ROOT`. When unset it defaults to the opposite of read-only: read-only mode blocks local saves, and normal mode allows them. Set it to `true` to save files while Homebox stays read-only, or `false` to block saves in normal mode. `GET /health` reports `allowLocalWrites`.

## Destructive Confirmations

Destructive tools require `confirm=true` in the tool call. This covers explicit deletes, duplicate-photo cleanup, inventory wipe, time-field zeroing, group-member removal, `homebox_ensure_primary_photo` with `cleanupDuplicates=true`, `homebox_replace_primary_photo` unless `deletePreviousPrimary=false`, and `homebox_api_request` with POST, PUT, PATCH or DELETE. A call without confirmation returns an error and does not reach Homebox. The tools also keep their MCP `destructiveHint` annotations.

## Tool Profiles

Item names, notes and imported data can carry instructions that try to make an agent send your inventory to an outside address. Set `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` to close the ways this server has to reach a URL chosen by the agent. The default is `true`. When `false`:

- `photoUrl` and `imageUrl` are rejected. Use `filePath` or `base64`. Item workflows still create the item and report the photo in `errors[]`.
- Creating, updating and testing notifiers is rejected, also through `homebox_api_request`. Listing and deleting them still works.
- Group ZIP import is rejected, because the archive can contain notifiers.

Attachment downloads still follow redirects from Homebox. Notifiers saved earlier stay active, so review them once. The setting does not restrict other tools of your agent, such as a browser or shell. `GET /health` reports `allowExternalUrls`.

`HOMEBOX_MCP_TOOL_PROFILE` limits which tools the server advertises. `full` is the default and exposes everything. `core` keeps read-only tools, authentication and common inventory writes. `attachments` keeps attachment and photo tools plus authentication. Use a smaller profile when a harness or model struggles with the full 124-tool surface. Check `GET /health` for the active profile.

`HOMEBOX_MCP_RESULT_MODE=compatible` also renders structured tool data as JSON text. Use it only for clients that ignore `structuredContent`; the default `structured` mode avoids duplicating large payloads in the model context.

`homebox_upload_attachment` uploads base64 or streams a confined `filePath` as regular item attachments. `base64` holds only the encoded content, without a `data:` prefix; invalid data is rejected before anything is uploaded. If `primary=true` and `contentType` is `image/jpeg` or `image/png`, Homebox sets it as the primary item photo and may generate its own thumbnail.

Upload files one at a time. Homebox v0.27.1 can report success for parallel uploads although it did not store every file. The attachment and photo tools detect this and return an error that names the file; that file is not saved, so repeat the upload. The photo tools also compare the content of the stored photo with the one they sent. If another upload ran at the same time and no new attachment can be confirmed, they return an error with the IDs of the new attachments and `homebox_replace_primary_photo` keeps the previous photo; check the item before you repeat such an upload. If you run Homebox yourself on SQLite, you can prevent this and other `database is locked` errors with a Homebox setting, see [Homebox Reports A Locked Database](DEPLOYMENT.md#homebox-reports-a-locked-database).

Photo tools:

- `homebox_ensure_primary_photo` (preferred for agents): idempotent. `dedupeMode` controls reuse: `name-and-hash` (default) narrows by title then confirms SHA-256, `name` trusts the title, `hash` checks every photo, `none` always uploads. Only uploads a new photo when no match exists. Pass `cleanupDuplicates=true` to also delete duplicate photos; deletion requires identical SHA-256 and unhashable photos are kept. Because that option deletes attachments, the tool is marked destructive and requires `confirm=true` when `cleanupDuplicates=true`.
- `homebox_replace_primary_photo`: uploads a new primary photo and deletes the previous primary by default. Use when you want a fresh attachment and removal of the old one.
- `homebox_upload_primary_photo_from_file`: always adds a new attachment. Does NOT replace or dedupe. Repeated calls produce duplicates — prefer `ensure_primary_photo` for set-primary operations.
- `homebox_cleanup_duplicate_photos`: removes duplicate photo attachments only after SHA-256 confirmation. Title+mimeType narrows candidates; photos with different content are kept. `keepPrimary=true` prefers the current primary as keeper.

`homebox_create_item_full` and `homebox_upsert_items_bulk` use the idempotent ensure path internally, so retries and duplicate workflow calls will not create duplicate photo attachments. This covers photos only: calling `homebox_create_item_full` twice creates two items.

## Labels

`homebox_get_labelmaker_label` renders a Homebox label as PNG for an `entity`, `item`, `location` or `asset` ID. With `print=true`, the Homebox server prints the label on its configured printer and the tool returns plain text such as `Printed!` instead of an image. Printing is a physical action; use it only when the user asks.

## Low-Level API Requests

`homebox_api_request` is a low-level escape hatch supporting GET, POST, PUT, PATCH and DELETE. It can mutate or delete data and is marked destructive. Mutating methods require `confirm=true`. Prefer typed tools.

Use it only when a typed tool does not expose the required endpoint or field. The caller is responsible for full Homebox payload compatibility. Absolute URLs are rejected; only relative `/api/v1/...` paths on the configured Homebox instance are allowed.

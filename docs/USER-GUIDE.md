# User Guide

This guide is for MCP clients and agents using Homebox MCP. Homebox MCP is an unofficial third-party server and is not affiliated with Homebox.

## Connect And Authenticate

For ChatGPT-compatible OAuth connectors, connect to the public `/mcp` URL, review the OAuth consent screen and complete the Homebox login form once. Later tool calls can omit `sessionKey`. Step-by-step ChatGPT setup: [`docs/CHATGPT.md`](CHATGPT.md).

Server operators should set `HOMEBOX_MCP_DATA_DIR` to persist OAuth client registrations and tokens. Without it, restarting Homebox MCP invalidates existing ChatGPT connector tokens and requires reconnecting.

For the stdio transport in a local harness, the server may be started with `HOMEBOX_TOKEN`. That token is the default session, so tools can be called without `sessionKey`. Without `HOMEBOX_TOKEN`, use `homebox_login` as below. OAuth is HTTP-only.

For static MCP auth or local clients:

1. Call `homebox_login` with Homebox username/password.
2. Reuse returned `sessionKey` for later tool calls.
3. Call `homebox_logout` when done. If a `sessionKey` stops working, call `homebox_login` again.

Account tools belong to the `full` profile (group `account`, see [Tool Profiles](#tool-profiles)):

- `homebox_revoke_all_tokens` revokes every Homebox session token of the user, including the current one; API keys are unaffected. It also ends the OAuth connections of the user, which then have to be authorized again.
- `homebox_register_user`, `homebox_forgot_password` and `homebox_reset_password` create an account or recover access. Local login must be enabled on Homebox for registration.

Raw Homebox tokens are accepted by most tools through `token`, but `sessionKey` or OAuth is preferred so tokens stay out of prompts.

When connected through MCP OAuth, the OAuth-authorized Homebox session is used automatically. The tools then have no `sessionKey` and `token` inputs and reject them, and the tools that manage sessions (`homebox_login`, `homebox_logout`, `homebox_register_token`, `homebox_refresh_session`) are not offered.

## Choose A Collection

A Homebox user can belong to several collections (Homebox groups). Tools work on the user's default collection unless `collectionId` is given.

1. Call `homebox_list_collections` to get the collection IDs. The default collection has `isDefault: true`.
2. Pass `collectionId` on every call for another collection, including follow-up calls that use item, location, tag or attachment IDs from it. Homebox does not find those IDs in a different collection.

```json
{
  "sessionKey": "session-123",
  "collectionId": "collection-uuid",
  "name": "Cordless drill",
  "locationName": "Garage/Shelf"
}
```

`homebox_delete_collection` and `homebox_wipe_inventory` also act on the default collection when `collectionId` is missing. Always pass it for them.

A 403 error that names the collection means that the user is not a member of it, or that the action needs the owner role there.

## Items And Locations

Homebox stores items and locations in one entity API. The tools keep them apart by name:

- `homebox_list_items` returns only items, `homebox_list_locations` only locations. The `assetId` filter is the exception: it finds the exact asset ID, also of an archived item or a location.
- `homebox_get_item` and `homebox_update_item` accept the ID of an item or of a location. `homebox_update_location` covers the usual fields of a location.
- `homebox_delete_item` and `homebox_delete_location` both keep the direct contents. They only lose their parent.

`parentId` is what contains the item: a location or another item. `locationId` is only for an item inside another item and records where it is kept. Homebox rejects it when the parent is a different location. In `homebox_create_item`, `locationId` and `locationName` without `parentId` simply set the location.

Both list tools return every match unless `pageSize` is set; `page` needs `pageSize`. `parentIds` finds only what is directly inside a location, not in its sub-locations. Archived entries appear only with `includeArchived: true`.

## Homebox UI Field Mapping

Use API field names in tool payloads.

| Homebox UI | API field |
|---|---|
| Purchase date / Data zakupu | `purchaseTime` (sent as `purchaseDate`) |
| Purchased from / Zakupiono od | `purchaseFrom` |
| Purchase price / Cena zakupu | `purchasePrice` |
| Manufacturer / Producent | `manufacturer` |
| Model | `modelNumber` |
| Serial number / Numer seryjny | `serialNumber` |
| Notes / Notatki | `notes` |
| Location / Lokalizacja | `parentId`; also `locationName` or `locationId` when creating |
| Location of an item inside another item | `locationId` |
| Tags / Tagi | `tagIds`; also `labels` (names) when creating |
| Custom fields / Pola własne | `customFields` |
| Primary photo / thumbnail | `homebox_set_primary_photo` |

Use `purchaseTime` or `purchaseDate` for the purchase date; both mean the same. `soldTime` and `soldDate` work the same way for the sale date. Homebox has no currency per item: it belongs to the collection (`homebox_update_collection`, profile `full`).

`customFields` is a simple `{ "Name": "value" }` object. New fields are stored as text. An existing number or boolean field keeps its type when the new value fits, otherwise it becomes text.

## Safe Updates

Homebox replaces the whole object on an update. The update tools therefore read the current object, merge your changes and send the full object back. Pass only what should change. This applies to items, locations, tags, attachments, maintenance entries, entity types, templates, notifiers, collections and user settings.

`homebox_update_item` example:

```json
{
  "sessionKey": "session-123",
  "itemId": "item-uuid",
  "patch": {
    "purchaseTime": "2026-05-17",
    "purchaseFrom": "AliExpress",
    "purchasePrice": 12.34,
    "manufacturer": "Acme",
    "notes": "",
    "customFields": { "Color": "red", "Old field": null }
  }
}
```

Rules for `patch`:

- An empty string clears a text or a date.
- `customFields` changes only the named fields. `null` removes a field.
- `tagIds` replaces all tags of the item, so include the tags to keep. `homebox_resolve_tags` turns names into IDs.
- `parentId` moves the item to another location or into another item. `null` takes it out.
- `archived: true` hides an item that is sold or gone and keeps its history.

Two updates of the same object at the same time can overwrite each other, because each one sends the full object. Make changes to one item one after another.

Homebox usually assigns `assetId` itself. Store order IDs such as AliExpress `AE-*` in `orderId`, `externalAssetId` or custom fields, unless you want to change the asset ID on purpose.

## Create One Item

`homebox_create_item` does the whole job in one call: it resolves tags and the location, stores purchase details, custom fields and external references, creates the item and can upload a photo from a public URL. For several items, or when an item may already exist, use [`homebox_upsert_items_bulk`](#create-or-update-many-items).

Homebox needs several requests for this. When a later request fails, the item already exists: the result then contains `itemId` and `errors` with the failed `stage`. Do not call the tool again for that item, because that creates a second one. Finish it with `homebox_update_item` (stage `details`) or `homebox_set_primary_photo` (stage `photo`).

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

## Create Or Update Many Items

`homebox_upsert_items_bulk` creates or updates many items in one call. An entry updates an existing item when one of these keys matches, checked in this order:

1. `externalAssetId`.
2. `orderId` together with the same `name`.
3. `name`.

`dedupeBy` limits which keys are used. An item that already carries a different external asset ID or order ID is never matched by a weaker key, so products of one order and repeated purchases of the same product stay separate. Give every product its own `externalAssetId` when the source has one.

An item that has an external asset ID or order ID is matched only when the entry has at least one of the same identifiers. An entry without a matching identifier creates a new item, even when the name is the same, and `warnings` names the existing item if the entry lacks its identifier. To update that item, add its identifier to the entry or use `homebox_update_item` with its ID. Items without identifiers are matched by name, except archived ones.

An entry that repeats an earlier entry of the same call is reported in `errors` and not written. An `errors` entry with an `itemId` means that the item exists but the named `stage` failed. Repeating the same import with the default `dedupeBy` completes it. With `dedupeBy` limited to `externalAssetId` or `orderId`, finish an item that failed in stage `details` by its `itemId` instead: its identifiers were not saved, so a repeated import would create a second item.

Options of the call apply to every entry:

- `createMissingTags` (default `false`) and `createMissingLocation` (default `true`). An entry can override both. Tags and locations that were not found are listed in the `warnings` of the entry, also in a dry run.
- `locationId` or `locationName` for entries without their own location.
- `tagMode`: `merge` (default) adds `labels` to the current tags of an updated item, `replace` removes the other tags. With `replace`, an empty `labels` list removes all tags. The tags are kept when an entry has neither `labels` nor `tagIds`, and also when none of its labels exists, so a typo cannot remove them; `warnings` reports it.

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

`homebox_resolve_location` (profile `extended`) finds a location by name or by a path like `Garage/Shelf` or `Garage > Shelf`. With `createMissing=true` it also creates the missing parts of the path.

`homebox_resolve_tags` turns tag names (`labels`) into IDs. It uses repeated names once, prefers exact case matches, falls back to case-insensitive matches, and creates missing tags with `createMissing=true`.

You rarely need either one before creating items: `homebox_create_item` and `homebox_upsert_items_bulk` accept `locationName` and `labels`.

## Photos And Attachments

For a photo from the web, use `photoUrl` when creating an item and `imageUrl` in `homebox_set_primary_photo`. Server-local `filePath` is disabled unless the operator explicitly configures `HOMEBOX_MCP_LOCAL_FILE_ROOT`. The server confines resolved paths beneath that root. Photo and attachment uploads stream from disk in bounded chunks; HEIC/HEIF photos are fully decoded and converted to JPEG in an isolated worker, with a decoded-pixel limit, concurrency limit and timeout. The same root lets attachment download tools stream saves with `saveTo` or `saveDirectory` to disk, so large files stay out of the model context. Never set this root to `HOMEBOX_MCP_DATA_DIR` or another directory containing OAuth data or secrets. Direct `base64` with `fileName` is the fallback. Photo uploads read from a private copy in the system temporary directory, so the root can be read-only. Downloads need a writable root: partial files stay in `.homebox-mcp-tmp/<instance>/` under it, and saved files must be on the same filesystem because publication uses hard links.

Use full-size product images for primary photos. Do not upload externally generated thumbnails as primary photos unless the user explicitly wants the small image.

## Read-Only Mode

Operators can set `HOMEBOX_MCP_READ_ONLY=true` to reject every Homebox write at the client layer, including writes through `homebox_api_request` and label printing. Reads, login and logout still work. Tools that only write are not offered, and tools that can do both lose the inputs for writing, such as `createMissing`. Boolean settings accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`; the server does not start with any other value, so a typo cannot leave read-only mode off. Check `GET /health` for the `readOnly` flag. This is defense in depth for demos and audits; it does not replace Homebox user permissions.

Local file saves are separate. `HOMEBOX_MCP_ALLOW_LOCAL_WRITES` controls `saveTo`/`saveDirectory` downloads beneath `HOMEBOX_MCP_LOCAL_FILE_ROOT`. When unset it defaults to the opposite of read-only: read-only mode blocks local saves, and normal mode allows them. Set it to `true` to save files while Homebox stays read-only, or `false` to block saves in normal mode. `GET /health` reports `allowLocalWrites`.

## Deletes And Confirmations

Tools that remove data or replace whole records require `confirm=true` in the tool call: every delete tool, `homebox_remove_collection_member`, `homebox_cleanup_duplicate_photos`, `homebox_import_inventory_csv`, `homebox_wipe_inventory` and `homebox_zero_item_time_fields`. `homebox_api_request` requires it for POST, PUT, PATCH and DELETE. A call without confirmation returns an error and does not reach Homebox. These tools also have the MCP `destructiveHint` annotation.

`confirm` is set by the agent, so it is not the consent of a person. Operators who do not want an agent to delete anything set `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false` (default `true`). The server then does not offer these tools and rejects DELETE requests, the CSV import, the inventory wipe and time-field zeroing, also through `homebox_api_request`. Adding and editing still work, so an edit can still overwrite a value, and removing a custom field with `null` is an edit. `GET /health` reports `allowDestructive`.

## External URLs

Item names, notes and imported data can carry instructions that try to make an agent send your inventory to an outside address. Set `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` to close the ways this server has to reach a URL chosen by the agent. The default is `true`. When `false`:

- The tools have no `photoUrl` and `imageUrl` inputs. Use `filePath` or `base64` in `homebox_set_primary_photo`.
- Creating, updating and testing notifiers is rejected, also through `homebox_api_request`. Listing and deleting them still works.
- Collection ZIP import is rejected, because the archive can contain notifiers.
- External links cannot be attached to an item, and the target of an existing link cannot be downloaded.

Downloads of files stored in Homebox still work, also when Homebox redirects to its file storage. Notifiers saved earlier stay active, so review them once. The setting does not restrict other tools of your agent, such as a browser or shell. `GET /health` reports `allowExternalUrls`.

## Tool Profiles

`HOMEBOX_MCP_TOOL_PROFILE` selects the tools the server offers. `standard`, `extended` and `full` build on each other:

| Profile | Tools | Use for |
|---|---|---|
| `standard` (default) | 25 | everyday work: items, locations, tags, custom fields, attachments and photos, maintenance, statistics |
| `extended` | 42 | full work with the inventory: also location tree and paths, tag edits, duplicates, CSV, barcode lookup, creating from templates, bulk actions, `homebox_api_request` |
| `full` | 91 | also administration: collections, members, ZIP backup, accounts, API keys, templates and entity types, notifiers, labels |
| `attachments` | 12 | only attachments, photos and sessions |
| `none` | 0 | your own list from `HOMEBOX_MCP_TOOLS_INCLUDE` |

A smaller profile costs less model context and makes it easier for the model to pick the right tool.

Two lists adjust the profile. They take tool names, with or without `homebox_`, and groups as `group:<name>`:

```dotenv
HOMEBOX_MCP_TOOL_PROFILE=extended
HOMEBOX_MCP_TOOLS_INCLUDE=group:templates,homebox_get_user_self
HOMEBOX_MCP_TOOLS_EXCLUDE=homebox_delete_item,homebox_delete_location
```

- `HOMEBOX_MCP_TOOLS_EXCLUDE` wins over `HOMEBOX_MCP_TOOLS_INCLUDE`.
- The safety switches (`HOMEBOX_MCP_READ_ONLY`, `HOMEBOX_MCP_ALLOW_DESTRUCTIVE`, `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS`) win over both. An included tool that a switch hides is reported in the log as `tool_include_ignored`.
- An unknown name stops the server at startup. For a name from version 0.5 the message gives the new one.
- The settings apply to the whole server, not to one user.
- The lists only choose what is offered. To forbid deletes, use `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false`.

Groups and the tools in them: [API-COVERAGE.md](API-COVERAGE.md#tools-by-group). `GET /health` reports the active profile. The server also tells the agent which groups are not enabled, so that it can ask the operator.

`HOMEBOX_MCP_RESULT_MODE=compatible` also renders structured tool data as JSON text. Use it only for clients that ignore `structuredContent`; the default `structured` mode avoids duplicating large payloads in the model context.

## Upload Files And Photos

`homebox_upload_attachment` adds a file to an item from `base64` or streams a confined `filePath`. `base64` holds only the encoded content, without a `data:` prefix; invalid data is rejected before anything is uploaded. Homebox makes the first photo of an item the primary one. To change the primary photo, use `homebox_set_primary_photo`.

Upload files one at a time. Homebox v0.27.1 can report success for parallel uploads although it did not store every file. The attachment and photo tools detect this and return an error that names the file; that file is not saved, so repeat the upload. The photo tools also compare the content of the stored photo with the one they sent. If another upload ran at the same time and no new attachment can be confirmed, they return an error with the IDs of the new attachments; check the item before you repeat such an upload. If you run Homebox yourself on SQLite, you can prevent this and other `database is locked` errors with a Homebox setting, see [Homebox Reports A Locked Database](DEPLOYMENT.md#homebox-reports-a-locked-database).

Photo tools:

- `homebox_set_primary_photo` sets the main photo. Give exactly one source: `attachmentId` for a photo that is already attached, or `imageUrl`, `filePath`, or `base64` with `fileName` for a new one. A new image is compared by SHA-256 with the photos of the item, and an identical one is reused instead of being uploaded again, so a retry does not create a copy.
- It never deletes anything. To replace a photo, delete the IDs from `previousPrimaryAttachmentIds` in its result with `homebox_delete_attachment`.
- `homebox_cleanup_duplicate_photos` (profile `extended`) removes duplicate photos only after SHA-256 confirmation. Title and MIME type narrow the candidates; photos with different content are kept. The current primary photo is kept unless `keepPrimary=false`. If a copy cannot be deleted, the tool continues with the others and lists it in `failedAttachmentIds`.

`homebox_create_item` and `homebox_upsert_items_bulk` do not upload a photo that the item already has with the same title and content. This covers photos only: calling `homebox_create_item` twice creates two items.

## Labels

`homebox_get_labelmaker_label` (profile `full`, group `labels`) renders a Homebox label as PNG for an `entity`, `item`, `location` or `asset` ID. With `print=true`, the Homebox server prints the label on its configured printer and the tool returns plain text such as `Printed!` instead of an image. Printing is a physical action; use it only when the user asks.

## Low-Level API Requests

`homebox_api_request` (profile `extended`, group `api`) is a low-level escape hatch supporting GET, POST, PUT, PATCH and DELETE. It can mutate or delete data and is marked destructive. Mutating methods require `confirm=true`. Prefer typed tools.

Use it only when a typed tool does not expose the required endpoint or field. It does not merge anything: a PUT with only some fields clears the others. The caller is responsible for the full Homebox payload. Absolute URLs are rejected; only relative `/api/v1/...` paths on the configured Homebox instance are allowed.

This tool reaches every endpoint, so an agent can use it for actions that the profile leaves out, such as removing a member of a collection. Profiles only choose the list of tools; they do not limit access. Two settings help:

- In your client, do not approve `homebox_api_request` permanently. One approval would cover reading as well as deleting.
- Operators who do not need it remove it with `HOMEBOX_MCP_TOOLS_EXCLUDE=api_request`. The safety switches apply to it in any case.

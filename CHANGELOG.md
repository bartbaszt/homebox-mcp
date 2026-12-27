# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 a minor bump may
contain breaking changes to configuration or tool contracts.

## [Unreleased]

## [0.6.0] - 2026-12-27

This release regroups the tools. **It breaks clients that call tools by their old names and servers
that rely on the full tool list.** The [migration tables](#migration-from-05x) below list every change.

If you use administration tools (collections, members, account, notifiers, templates), set
`HOMEBOX_MCP_TOOL_PROFILE=full`, or add only what you need with `HOMEBOX_MCP_TOOLS_INCLUDE`.

### Changed

- **Breaking:** the server offers 25 tools by default instead of 124. The new default profile
  `standard` covers everyday work with items, locations, tags, files and maintenance. `extended` (42
  tools) adds advanced inventory work, and `full` (91 tools) adds administration. The tool definitions
  that a client loads shrink from about 44,000 tokens to about 14,000.
- **Breaking:** tools that did the same under an `item` and an `entity` name are now one tool, and
  tools that differed only in a detail became one tool with a parameter.
- **Breaking:** tools use one vocabulary: item, location and collection. "Group" and "entity" are gone
  from the names, except for entity types.
- **Breaking:** every tool rejects unknown parameters. Before, most tools ignored them, so a misspelled
  parameter had no effect and no error.
- **Breaking:** free-form `body` parameters became named parameters with descriptions.
- **Breaking:** `homebox_import_inventory_csv` needs `confirm=true`. A row with a known `HB.import_ref`
  replaces the whole item, so tags, custom fields and values without a column in the file are lost.
- `HOMEBOX_MCP_READ_ONLY=true` hides the tools and parameters that cannot work in this mode.
  `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` and MCP OAuth connections do the same for theirs.
- `homebox_create_item` does everything that `homebox_create_item_full` did, and stores every field that
  it accepts.
- `homebox_set_primary_photo` uploads a photo or selects an existing one. It does not upload the same
  photo twice and never deletes one. The result has `previousPrimaryAttachmentIds`, so the old photo
  can be removed with `homebox_delete_attachment`.
- `homebox_list_collections` marks the default collection with `isDefault`.

### Added

- `HOMEBOX_MCP_TOOLS_INCLUDE` and `HOMEBOX_MCP_TOOLS_EXCLUDE` add tools to a profile or remove them, by
  tool name or by group, for example `group:templates`. The profile `none` offers only the included
  tools. An unknown name stops the start, and an old name points to the new one.
- `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false` blocks everything that removes data (deletes, the inventory wipe,
  the reset of time fields and the CSV import), also through `homebox_api_request`, and hides these
  tools. Edits still work, so existing values can still be overwritten. `/health` reports
  `allowDestructive`.
- `homebox_update_item` accepts `customFields` as names and values. `null` removes a field, which no
  item tool could do except a full replace.
- `homebox_list_items` filters by `hasPhoto` and finds an item by `assetId`.
- `homebox_list_locations` filters by text, parent and tags, returns pages, and finds archived locations
  with `includeArchived`.
- `homebox_get_statistics` accepts `start` and `end` for purchase prices. Homebox applies them to the
  day when an item was added, not to the purchase date, and does not count the day `end` itself.

### Removed

- **Breaking:** the `core` profile. A server with `HOMEBOX_MCP_TOOL_PROFILE=core` does not start and names
  the replacement: `standard`, with `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false` or `HOMEBOX_MCP_READ_ONLY=true`
  to limit changes.
- **Breaking:** tools for raw PUT and PATCH requests to an item. Use `homebox_update_item`, or
  `homebox_api_request` for anything else.
- **Breaking:** the bulk action that sets primary photos. Homebox v0.27.1 also runs it on items that
  already have a primary photo, and they end up with two. Use `homebox_set_primary_photo` for each item.

### Fixed

- An edit of a tag, entity type, template, notifier, maintenance entry, collection, user or user
  settings keeps the fields that it does not name. Homebox replaces the whole record, so renaming a tag
  also removed its description, color, icon and parent, and renaming a notifier turned it off.
- `homebox_update_attachment` and `homebox_delete_attachment` stop with an error when the attachment is
  not in the given item. Homebox does not check this, so a wrong `itemId` changed or deleted a file of
  another item.
- `homebox_search_from_barcode` works. It sent a parameter name that Homebox does not know, so every
  call failed.
- `homebox_change_password` sends the field names that Homebox expects.
- `homebox_wipe_inventory` offers the option `wipeTags`. The old description named `wipeLabels`, which
  Homebox ignores. The description now also says that a wipe removes every item and every location,
  whatever the options are.
- Purchase price statistics can cover more than the last month.
- `HOMEBOX_MCP_READ_ONLY=true` also blocks printing through `homebox_get_labelmaker_label`.
- Downloads are no longer marked as destructive, so clients need not ask before each one. They never
  overwrite a file.
- Clients that check results against the output schema show the reason of a failed call. They reported
  a schema mismatch instead.
- `homebox_upsert_items_bulk` with `tagMode=replace` removes all tags when an entry has an empty `labels`
  or `tagIds` list. It kept them and reported an update. When none of the given labels exists, the tags
  stay and `warnings` says so.
- `homebox_cleanup_duplicate_photos` reports what it deleted when a later delete fails.
  `failedAttachmentIds` names the copies that are still attached.
- `homebox_list_items` rejects `page` without `pageSize`, and `homebox_download_attachment` rejects
  `fileName` without `saveDirectory`. Both parameters had no effect in that case.
- The OAuth consent page works for clients with an IPv6 loopback redirect such as `http://[::1]:8080`.
  The browser blocked the redirect after the login.
- A damaged HEIC file with deeply nested or cut boxes gives a validation error instead of an internal
  error.
- `docs/DEPLOYMENT.md` said that a password change keeps all sessions. Homebox v0.27.1 ends every other
  session of the user. The session that made the change and the API keys keep working.

### Security

- `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` also covers external links. An agent could attach a link to an
  address of its choice and then download it, so the server sent a request to that address. Creating
  such a link and downloading its target are now blocked. Files stored in Homebox are not affected.
- The error for an unknown `sessionKey` no longer repeats the key.

### Migration From 0.5.x

All names have the prefix `homebox_`. Tools that are not listed keep their name.

| Old tool | New tool | What changes |
| --- | --- | --- |
| `list_entities` | `list_items` | items only; `homebox_list_locations` lists locations |
| `get_asset_by_asset_id` | `list_items` | with `assetId` |
| `get_entity` | `get_item` | also reads locations |
| `create_item_full`, `create_entity` | `create_item` | flat parameters |
| `put_item`, `patch_item`, `put_entity`, `patch_entity` | `update_item` | changed fields in `patch`; the rest is kept |
| `delete_entity` | `delete_item` | locations have `homebox_delete_location` |
| `import_items_bulk` | `upsert_items_bulk` | same behavior |
| `duplicate_entity` | `duplicate_item` | |
| `get_entity_path` | `get_item_path` | |
| `list_entity_field_names` | `list_custom_fields` | |
| `list_entity_field_values`, `list_custom_field_values` | `list_custom_fields` | with `field` |
| `list_entities_tree` | `list_location_tree` | |
| `find_or_create_location` | `resolve_location` | with `createMissing=true` |
| `get_tag` | `list_tags` | |
| `list_entity_attachments` | `list_attachments` | |
| `upload_entity_attachment` | `upload_attachment` | |
| `download_entity_attachment` | `download_attachment` | the result has `itemId` |
| `update_entity_attachment` | `update_attachment` | |
| `delete_entity_attachment` | `delete_attachment` | |
| `create_external_entity_attachment` | `create_external_attachment` | `url`, `title` and `type` |
| `set_primary_attachment` | `set_primary_photo` | with `attachmentId` |
| `ensure_primary_photo`, `upload_primary_photo_from_file` | `set_primary_photo` | |
| `replace_primary_photo` | `set_primary_photo` | then `delete_attachment` for the previous photo |
| `list_entity_maintenance` | `list_maintenance` | with `itemId` |
| `create_entity_maintenance` | `create_maintenance_entry` | |
| `list_group_statistics` | `get_statistics` | |
| `list_location_statistics` | `get_statistics` | with `by=location` |
| `list_tag_statistics` | `get_statistics` | with `by=tag` |
| `list_purchase_price_statistics` | `get_statistics` | with `by=purchase_price` |
| `export_entities` | `export_inventory_csv` | |
| `bill_of_materials` | `export_inventory_csv` | with `report=bill_of_materials` |
| `import_entities` | `import_inventory_csv` | |
| `list_entity_templates` | `list_templates` | |
| `get_entity_template`, `create_entity_template`, `update_entity_template`, `delete_entity_template` | `get_template`, `create_template`, `update_template`, `delete_template` | `customFields` instead of `fields` |
| `create_entity_from_template` | `create_item_from_template` | |
| `action_create_missing_thumbnails`, `action_ensure_asset_ids`, `action_ensure_import_refs` | `run_inventory_action` | with `action` |
| `action_set_primary_photos` | `set_primary_photo` | one item per call |
| `action_wipe_inventory` | `wipe_inventory` | |
| `action_zero_item_time_fields` | `zero_item_time_fields` | |
| `get_group` | `list_collections` | |
| `create_group`, `update_group`, `delete_group` | `create_collection`, `update_collection`, `delete_collection` | |
| `list_group_members`, `remove_group_member` | `list_collection_members`, `remove_collection_member` | |
| `list_group_invitations`, `create_group_invitation`, `delete_group_invitation` | `list_collection_invitations`, `create_collection_invitation`, `delete_collection_invitation` | |
| `accept_group_invitation` | `accept_collection_invitation` | `invitationToken` instead of `invitationId` |
| `list_group_exports`, `get_group_export` | `list_collection_exports` | |
| `start_group_export`, `delete_group_export` | `start_collection_export`, `delete_collection_export` | |
| `download_group_export_artifact` | `download_collection_export` | |
| `import_group_zip` | `import_collection_zip` | |
| `logout_homebox` | `revoke_token` | |
| `logout_all_homebox` | `revoke_all_tokens` | |

| Old parameter | Replacement |
| --- | --- |
| `entityId` | `itemId` |
| `body` | the named parameters of the tool, for example `name` and `notes` of `create_item` |
| `body` of `update_user_settings` | `settings`; other settings are kept, and only `homebox_api_request` can remove one |
| `currency` of `create_group` | `update_collection`, because Homebox ignores it on create |
| `patch.fields` of `update_item` | `patch.customFields` |
| `locationOverrideId` of the create and bulk tools | `locationId` together with `parentId` |
| `syncChildItemsLocations` | `syncChildEntityLocations` of `update_item` |
| `names` of `resolve_tags` | `labels` |
| `name` of `resolve_location` | `locationName` |
| `photoUrl` of the photo tools | `imageUrl` (`create_item` and the bulk tool keep `photoUrl`) |
| `primary` of `upload_attachment` and `update_entity_attachment` | `set_primary_photo` |
| `dedupe`, `dedupeMode` | none: the content is always compared |
| `cleanupDuplicates`, `deletePreviousPrimary` | `cleanup_duplicate_photos`, `delete_attachment` |
| `query` and `filterChildren` of the list tools | the named filters, or `homebox_api_request` |

## [0.5.7] - 2026-12-27

### Changed

- The Docker image runs on Node.js 26, the current LTS line, instead of Node.js 24. The npm package
  still supports Node.js 24 or newer.

## [0.5.6] - 2026-12-26

### Fixed

- `homebox_upsert_items_bulk` and `homebox_import_items_bulk` no longer overwrite an item that has an
  `External Asset ID` or `Order ID` when an entry has the same name but none of these identifiers.
  Such an entry now creates a new item, and `warnings` names the existing one if the entry lacks its
  identifier. To update the existing item, add its identifier to the entry.
- Both tools read all pages of the search for an existing item. They stopped after 100 results for a
  name and 500 for an order ID, so in a large inventory a repeated import could create duplicates.
- Items whose name contains a double quote (`27" monitor`) or looks like an asset ID (`#12`) are found
  again. Homebox gives these characters a meaning in a search, so a repeated import could create
  duplicates.

## [0.5.5] - 2026-12-26

### Fixed

- Photo tools no longer return the attachment of another upload that ran at the same time. They
  picked the first new attachment with the same name, or any new one if no name matched. Now the
  content must match (SHA-256), otherwise the tool returns an error with the IDs of the new
  attachments. `homebox_replace_primary_photo` could also delete the previous photo although Homebox
  had stored only a photo of the same name from another upload; it now deletes nothing in that case.
- Photos larger than `HOMEBOX_MCP_MAX_DOWNLOAD_BYTES` but within `HOMEBOX_MCP_MAX_UPLOAD_BYTES` are
  recognized as duplicates.

## [0.5.4] - 2026-12-26

### Security

- The in-memory session store can no longer be filled up for good. Sessions without an expiry date
  never ended, so after 1000 of them every `homebox_login` and `homebox_register_token` failed until
  a restart. A full store now ends the least recently used session of the Homebox user with the most
  sessions, so one user cannot push out the sessions of others. The session from `HOMEBOX_TOKEN` is
  never ended this way. The new log event `session_evicted` reports it.

### Changed

- `homebox_register_token` checks the token with Homebox before it stores it, and rejects an
  `expiresAt` that is not a valid date. Before, such a session never expired.

## [0.5.3] - 2026-12-25

### Security

- `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` rejects photo URLs, notifier create, update and test, and
  group ZIP import. A prompt injection can then no longer use this server to send inventory data to a
  URL of its choice. The default is `true`, so nothing changes until you set it. `/health` reports
  `allowExternalUrls`.

## [0.5.2] - 2026-12-24

### Security

- The Docker base image is pinned by digest, and every GitHub Action in the build and release workflows
  is pinned by commit SHA. A moved tag can no longer change what goes into an image or an npm release.
  Dependabot proposes the updates.

## [0.5.1] - 2026-12-24

### Fixed

- `HOMEBOX_BASE_URL` with a path, such as `https://example.com/homebox` behind a reverse proxy, now
  works. The path was ignored, so every request went to the root of the host. A trailing `/api` or
  `/api/v1` is removed. If you pasted the address of a Homebox page, such as
  `https://homebox.example.com/home`, shorten it to the address of the instance.
- Attachment uploads and the CSV and ZIP imports reject `base64` that is not valid base64, for example
  with a `data:` prefix. Homebox stored a damaged file and the tool reported success.
- `npm start` reads `.env` from the current directory, as the README describes. Variables that are
  already set win over the file.
- `homebox_upsert_items_bulk` and `homebox_import_items_bulk` read the tag and location lists once per
  call instead of once per item.
- An OAuth connection survives an unclear Homebox answer to a token refresh, such as a `403` from a
  proxy, `429` or a maintenance page. The client gets `503` and can retry. Only `401` from Homebox ends
  the connection.
- The OAuth login form names the real reason when Homebox is down, throttles logins or answers
  unexpectedly, instead of asking to check the password.
- Clearing the stay-logged-in box in the OAuth login form has an effect.
- `GET` and `DELETE` on the MCP endpoint are answered with `405`. A `GET` opened an idle stream without
  any limit on their number.
- Requests from many addresses no longer use up the rate limit of all other clients on the MCP, token,
  metadata and health endpoints. OAuth registration and login keep a limit for all addresses together.

### Added

- `POST /oauth/revoke` (RFC 7009) ends an OAuth connection.
- Warnings, errors and security events are written to stderr as JSON lines, without passwords or
  tokens. See `docs/DEPLOYMENT.md`.

### Security

- A server without an API token and without OAuth rejects requests from web pages on a DNS name other
  than `localhost`. DNS rebinding let any page that you opened call such a server.

## [0.5.0] - 2026-12-24

This release changes some settings and tool contracts. Before upgrading, check that:

- boolean settings are `true`/`false`, `1`/`0`, `yes`/`no` or `on`/`off`. Any other value now stops the
  start;
- imports do not rely on replacing tags. Labels are now added to the current tags of an existing item;
  `tagMode: "replace"` restores the old behavior;
- clients do not send `currency` for items or `dryRun` in single entries of a bulk call.

### Fixed

- `homebox_list_items` ignored `collectionId` and always returned items of the default collection,
  because it was sent as `groupId`, which Homebox does not read.
- `homebox_create_location`, `homebox_find_or_create_location` and item workflows with a missing
  `locationName` created an item instead of a location, because Homebox ignores `isLocation` on
  create. They now send the location `entityTypeId`. To repair an entity created by an older version,
  call `homebox_patch_entity` with the `entityTypeId` of a location type from
  `homebox_list_entity_types`; its children keep their parent.
- Bulk upsert and import no longer overwrite a different item. An item with another external asset ID
  or order ID is never matched by a weaker key, an order ID match also needs the same name, and an
  entry that repeats an earlier entry of the same call is reported in `errors`.
- `homebox_create_item_full` returns `itemId` and `errors` when a step fails after the item was
  created, instead of an error that led to duplicates on retry. Bulk tools report the same way.
- `homebox_create_item` and the item workflows save `insured`, `archived`, `assetId` and
  `syncChildEntityLocations` on new items. Homebox drops these keys on create, so they are now sent
  with a follow-up update.
- The server no longer starts when a boolean setting such as `HOMEBOX_MCP_READ_ONLY` has an unknown
  value. Before, `enabled` or a typo silently meant `false`, so read-only mode stayed off.
- Photo uploads from `filePath` work when `HOMEBOX_MCP_LOCAL_FILE_ROOT` is mounted read-only, as the
  docs recommend. The private copy is now created in the system temporary directory, and the source
  file is always closed when an upload fails.
- Servers that share one `HOMEBOX_MCP_LOCAL_FILE_ROOT` no longer break each other's downloads and photo
  uploads when one of them removes temporary directories older than 24 hours.
- Attachment and photo tools return an error when Homebox reports success but does not store the file.
  Homebox v0.27.1 does this when several writes run at the same time. `homebox_replace_primary_photo`
  then keeps the previous photo, even if another file was added to the item in the meantime.
- Setting the primary photo or updating an attachment no longer clears its title. The lost title also
  made `homebox_ensure_primary_photo` and repeated imports with a photo upload a duplicate. A photo that
  lost its title is now recognized by its content and gets the title back; duplicates that already
  exist have to be deleted with `homebox_delete_attachment`.
- The sale date is saved. `soldTime` is now sent as `soldDate`, the only key that Homebox reads.
- Bulk upsert and import apply `createMissingTags` and `createMissingLocation` of the call. Before, the
  defaults of each entry overrode them, so `createMissingTags: true` had no effect and labels were lost.
  An entry's `locationName` now also takes precedence over the `locationId` of the call.
- Item workflows report tags and locations that were not found in `warnings`. Before, the item was
  saved without them and the result did not say so.
- Importing an item again keeps tags that were added to it in the meantime. Before, they were removed.
- `photoIsPrimary: false` uploads the photo as an additional one. Before, the photo was skipped.

### Removed

- `currency` in the item tools. Homebox has no currency per item and ignored the value. Use
  `homebox_update_group` for the currency of a collection.
- `dryRun` in single entries of a bulk call, which was accepted but ignored. Use `dryRun` of the call.

### Added

- `tagMode` for bulk upsert and import: `merge` (default) adds labels to the tags of an existing item,
  `replace` replaces them.
- Optional `collectionId` on every tool that works on collection data, including writes, workflows,
  attachments, group administration and `homebox_api_request`. Without it, tools keep using the
  user's default collection.
- CI job `Homebox E2E` that runs the E2E suites against a disposable Homebox v0.27.1 container, and
  `HOMEBOX_E2E_URL` to do the same locally.
- CI workflow that builds, lints and tests every pull request (`Build and test`).
- `npm run check` also type-checks the tests, runs oxlint with type-aware rules, and reports
  unused files, exports and dependencies with knip.

### Security

- The Docker image installs pending Alpine security updates at build time and no longer contains
  npm, which the server does not use. This removes the known vulnerabilities in `busybox` and in
  the packages bundled with npm.

## [0.4.0] - 2026-12-23

### Added

- npm distribution as `@bartbaszt/homebox-mcp` with a `homebox-mcp` CLI shim, plus
  `server.json` metadata for the official MCP Registry (`io.github.bartbaszt/homebox-mcp`).
- GitHub Actions release workflow that publishes the npm package through trusted
  publishing (OIDC) and then the MCP Registry entry.
- Per-IP and per-principal rate limits on `/health`, OAuth metadata, the authorize page,
  `/mcp`, `/mcp/sse` and `/mcp/messages`, configurable with
  `HOMEBOX_MCP_IP_RATE_LIMIT_PER_MINUTE` and `HOMEBOX_MCP_PRINCIPAL_RATE_LIMIT_PER_MINUTE`.
  Limits are in-memory per process; multi-replica deployments also need proxy/WAF limits.
- `HOMEBOX_MCP_RESULT_MODE=compatible` duplicates structured tool data as JSON text for
  clients that ignore `structuredContent`. The default `structured` mode keeps text short.
- Workflow-level `contents: read` permission for the Docker GitHub Actions workflow.
- Native stdio transport for local MCP harnesses: `--stdio`, `--http`, `--transport`, and
  `HOMEBOX_MCP_TRANSPORT=http|stdio`. HTTP stays the default.
- Optional `HOMEBOX_TOKEN` (with `HOMEBOX_USERNAME` label) pre-registers a `default` session in
  stdio mode, so tools work without a `homebox_login` round-trip.
- stdio integration test that launches the real CLI with the MCP SDK stdio client.
- `docs/STDIO.md` with local harness setup, environment variables, and security notes.
- `saveTo`/`saveDirectory`/`fileName` options on attachment download tools. Saved files stay
  beneath `HOMEBOX_MCP_LOCAL_FILE_ROOT`, use exclusive creation, and keep base64 out of the
  model context.
- `filePath` upload source for attachment tools as an alternative to base64. It is confined to
  `HOMEBOX_MCP_LOCAL_FILE_ROOT`, streams the file from disk in bounded chunks with an exact
  Content-Length, and keeps file content out of the model context.
- `HOMEBOX_MCP_TOOL_PROFILE` with `full`, `core` and `attachments` surfaces for harnesses with
  small tool budgets.
- `HOMEBOX_MCP_READ_ONLY=true` blocks all Homebox writes at the client layer while keeping
  reads, tool discovery, login and logout available. `/health` reports the mode.
- `HOMEBOX_MCP_ALLOW_LOCAL_WRITES` separates local `saveTo`/`saveDirectory` downloads from
  Homebox read-only mode. It defaults to `!HOMEBOX_MCP_READ_ONLY`; `/health` reports it.
- Tool-surface tests covering every registered tool and every `core`/`attachments` profile
  member, plus a streamed-upload failure test for a file that shrinks mid-transfer.
- Attachment upload file names are sanitized before multipart encoding, so path separators
  cannot reach Homebox titles.
- HEIC/HEIF photo input is decoded and normalized to JPEG for `filePath`, `base64` and
  public URL sources, using `heic-convert`.
- HEIC decode guards: `HOMEBOX_MCP_MAX_IMAGE_PIXELS`, `HOMEBOX_MCP_HEIC_CONCURRENCY`,
  `HOMEBOX_MCP_HEIC_TIMEOUT_MS`, worker isolation and a bounded conversion queue.
- Photo workflow `filePath` uploads stream JPEG/PNG/WebP from disk and deduplicate by a
  streamed SHA-256 hash. HEIC/HEIF is still decoded to JPEG because the converter needs the
  whole image.
- `saveTo`/`saveDirectory` attachment downloads stream the response to disk instead of
  buffering it, enforce the download limit while writing, and remove partial files on error.
- `homebox_ensure_primary_photo` accepts `dedupeMode`: `name-and-hash` (default), `name`,
  `hash` or `none`. The default no longer trusts a matching title without a content hash.
- Real Homebox write E2E coverage (gated by `HOMEBOX_E2E_DESTRUCTIVE=1`): creates its own
  items, uploads and saves an attachment, runs a workflow, verifies deletion, and cleans up
  in `afterAll`.
- Real OAuth E2E through the consent screen with PKCE and a tool call using the issued token.
- Destructive tools require `confirm=true` before they run. This covers deletes, duplicate-photo
  cleanup, inventory wipe, time-field zeroing, member removal, and mutating
  `homebox_api_request` calls.

### Fixed

- Streamed multipart uploads now include the CRLF before each boundary and always send the
  file name field, so real Homebox accepts them.
- Multipart upload `Content-Type` values are validated as MIME types without control
  characters before reaching the manual stream headers.
- Streamed file saves retry partial `FileHandle.write` calls, report the actually written
  byte count, and publish a temporary `.part` file only after closing the handle. Failed
  downloads remove the temporary file.
- Local file hashing reads at most the initial file size and fails if the file changes
  during the hash.
- Photo `filePath` workflows use one private snapshot under `HOMEBOX_MCP_LOCAL_FILE_ROOT`
  for MIME inspection, SHA-256 and upload, then remove it in `finally`.
- MCP tool calls propagate the request abort signal to Homebox HTTP requests and HEIC
  workers, and multi-step workflows check it between mutations. Cancellation is not a
  rollback.
- Incoming photo hashes are computed lazily, only for dedupe modes that compare hashes.
- HEIC-converted photo names are normalized to `.jpg`, and stale
  `.homebox-mcp-snapshot-*` plus `.homebox-mcp-*.part` files older than 24 hours are removed
  at startup.
- Download publication reports when the filesystem does not support hard links.
- Streamed multipart bodies are cancelled on every exit path, including read-only
  rejection and an already-aborted request.
- External URL fetches and local hash, snapshot and save loops honor MCP cancellation.
- Photo hashing is computed only when a dedupe mode compares hashes.
- HEIC concurrency slots are released after the worker terminates.
- Startup temporary-file cleanup recurses into subdirectories without following symlinks.
- Duplicate-photo cleanup uses title/MIME only as candidates and deletes only after SHA-256
  confirmation. Unhashable photos are kept with a warning.
- Bulk upsert records item success separately from photo failure: `itemId`, `photoStatus` and
  `photoError` stay in the result, and the error entry carries `stage: "photo"`.
- `Retry-After` considers only the rate limit buckets that are actually exhausted.
- Redirect and error HTTP responses are destroyed instead of drained, and download
  responses are closed when save setup fails.
- Hardlink diagnostics distinguish permission errors from unsupported filesystems.
- Internal snapshots and download `.part` files live in a per-instance directory under
  `.homebox-mcp-tmp`; startup cleanup removes only stale instance directories and never user
  files.
- HEIC limiter passes a released slot directly to the next waiter, so active workers never
  exceed the configured concurrency.
- Saved downloads check cancellation again before publication, and snapshots compare
  `mtimeNs`/`ctimeNs` as well as size.
- `HOMEBOX_MCP_RESULT_MODE=compatible` renders fallback text lazily and replaces binary
  `base64`/`text` payloads with length metadata.

## [0.3.0] - 2026-12-23

### Added

- Homebox v0.27.1 compatibility: `locationId` is now a separate location override from
  `parentId` instead of an alias, entity listing accepts `matchAllTags`, `entityTypeIds`
  and `orderDirection`, and the strict item create schema accepts `manufacturer` and
  `modelNumber`. Workflow tools accept `locationOverrideId` for the v0.27 override.
- New tools: `homebox_get_labelmaker_label`, `homebox_logout_all_homebox`,
  `homebox_register_user`, `homebox_forgot_password` and `homebox_reset_password`.

### Security

- Updated transitive dependencies to resolve 14 Dependabot alerts: `hono` to 4.13.28,
  `@hono/node-server` to 2.1.11, `fast-uri` to 3.1.9, `ip-address` to 10.7.7,
  and `body-parser` to 2.4.0.

### Changed

- Updated `@modelcontextprotocol/sdk` to 1.32.3, `@types/node` to 26.6.12,
  `typescript` to 7.1.2, `tsx` to 4.23.16, and `vitest` to 5.1.2.

### Fixed

- `homebox_create_qr_code` now uses Homebox's real contract, `GET /api/v1/qrcode?data=<data>`,
  and returns the generated JPEG image instead of a JSON body sent to a non-existent
  `POST /api/v1/qrcode` endpoint. The tool takes a required `data` string.
  The integration test mock was corrected to match.
- `homebox_change_password` now calls `PUT /api/v1/users/self/change-password`, the route
  registered by Homebox v0.26.2 and v0.27.1, instead of the nonexistent
  `PUT /api/v1/users/change-password`. The integration test mock was corrected to match.

## [0.2.1] - 2026-09-30

### Security

- Bumped `ip-address` to 10.7.2 (transitive via `@modelcontextprotocol/sdk` -> `express-rate-limit`).
  Fixes four moderate-severity advisories affecting `<=10.7.0`: `Address6.isLinkLocal()` recognized
  `fe80::/64` instead of `fe80::/10`; no classifier recognized the NAT64 local-use range
  `64:ff9b:1::/48`; `isInSubnet()` and `isHostInSubnet()` compared addresses of different families as
  if they shared an address space, so an allowlist check could admit an address outside its range;
  and `Address6` built a parse diagnostic proportional to input length with no bound. Combined, these
  allowed SSRF and trust-boundary bypass against this server's own address allowlisting, plus a
  single-request stall. This server does not depend on `ip-address` for its own SSRF checks, so
  exposure was limited to the shared `express-rate-limit` dependency.
- Bumped `fast-uri` to 3.1.8 (transitive via `@modelcontextprotocol/sdk` -> `ajv`), fixing
  inconsistent host case normalization via percent-encoded octets.

## [0.2.0] - 2026-08-19

Security release. OAuth authorization now requires an explicit, informed consent step.

### Added

- Opt-in OAuth redirect allowlist through `HOMEBOX_MCP_OAUTH_ALLOWED_REDIRECT_ORIGINS`, enforced at
  both dynamic client registration and authorization so tightening it also invalidates clients
  already persisted in `oauth-store.json`.

### Changed

- **Breaking (OAuth clients that posted directly to `/oauth/authorize`)**: `POST /oauth/authorize`
  now requires an explicit consent decision, `action=allow`. Browser-driven connectors are
  unaffected; they press the new Authorize button.

### Security

- `/oauth/authorize` now renders an informed-consent screen before issuing an authorization code. It
  names the requesting client (marked as client-declared and unverified), the host that will receive
  the code, the requested scope, the MCP resource and the client ID. A successful Homebox login is no
  longer treated as implicit consent, which closes a consent-phishing path in which a crafted
  authorize link for an attacker-registered client obtained delegated access to the user's Homebox
  account.
- `Cancel` on the consent screen redirects back with `error=access_denied` and never uses the
  submitted Homebox credentials.
- The consent screen is served with `Content-Security-Policy` (`default-src 'none'`, hashed inline
  stylesheet, `form-action 'self' <redirect-origin>`, `base-uri 'none'`, `frame-ancestors 'none'`),
  `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and
  `Cache-Control: no-store`.

## [0.1.0] - 2026-08-18

First tagged release. Container images are now public on GHCR and versioned; `latest` follows
releases, `edge` follows `master`.

### Added

- Remote MCP server for a single Homebox instance over Streamable HTTP, with a legacy SSE transport
  for ChatGPT compatibility.
- Named tools covering the Homebox v0.26 Entity Merge API: entities, attachments, locations, tags,
  entity types, templates, custom fields, maintenance, groups and invitations, statistics, ZIP
  export/import, bill of materials, actions, API keys, user self-service, assets, barcode lookup and
  QR codes, plus the `homebox_api_request` escape hatch.
- Item workflow tools: `homebox_resolve_tags`, `homebox_resolve_location`,
  `homebox_find_or_create_location`, `homebox_create_item_full`,
  `homebox_upload_primary_photo_from_file`, `homebox_replace_primary_photo`,
  `homebox_ensure_primary_photo`, `homebox_cleanup_duplicate_photos`, `homebox_upsert_items_bulk`
  and `homebox_import_items_bulk`.
- ChatGPT-compatible OAuth with dynamic client registration, single-use refresh tokens with
  two-phase rotation, and optional on-disk persistence via `HOMEBOX_MCP_DATA_DIR`.
- In-memory `sessionKey` login flow for non-OAuth clients; passwords are never stored.
- MCP resource protocol for attachments and image content in download responses.
- Opt-in CORS allowlist through `HOMEBOX_MCP_ALLOWED_ORIGINS`.
- Opt-in local photo uploads confined to `HOMEBOX_MCP_LOCAL_FILE_ROOT`.
- Docker Compose deployment with a hardened image (read-only rootfs, dropped capabilities,
  non-root user, healthcheck) and direct HTTPS or reverse-proxy termination.
- `GET /health` now reports the running build version.

### Security

- Fails closed on non-local listeners without `HOMEBOX_MCP_API_TOKEN` or OAuth, and rejects
  placeholder tokens.
- Requires `HOMEBOX_MCP_PUBLIC_URL` whenever OAuth is enabled so access tokens bind to a stable
  resource identifier.
- SSRF-safe public URL fetching with per-redirect address validation and hard byte limits.
- Open SSE streams follow refresh-token rotation and close when the OAuth grant is revoked.

[Unreleased]: https://github.com/bartbaszt/homebox-mcp/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/bartbaszt/homebox-mcp/compare/v0.5.7...v0.6.0
[0.5.7]: https://github.com/bartbaszt/homebox-mcp/compare/v0.5.6...v0.5.7
[0.5.6]: https://github.com/bartbaszt/homebox-mcp/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/bartbaszt/homebox-mcp/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/bartbaszt/homebox-mcp/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/bartbaszt/homebox-mcp/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/bartbaszt/homebox-mcp/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/bartbaszt/homebox-mcp/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/bartbaszt/homebox-mcp/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/bartbaszt/homebox-mcp/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/bartbaszt/homebox-mcp/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/bartbaszt/homebox-mcp/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/bartbaszt/homebox-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/bartbaszt/homebox-mcp/releases/tag/v0.1.0

# Testing

## Agent Verification Cadence

Use the smallest existing test that exercises a change, while preserving the final full-suite gate:

- **Change:** run the affected `tests/integration/*.test.ts` file with `npx vitest run <existing-test-path>`. Use `npm run build` for type or interface changes; record gaps when no focused test exists.
- **Batch:** run broader affected integration tests (or `npm test` when the impact is cross-cutting), and `npm run build` when applicable.
- **Regression:** rerun the reproduced failure and adjacent affected tests after a fix.
- **Verify:** run `npm run check` against the final state, plus the opt-in real E2E suite below when required and authorized.

Capture actual commands and results. A targeted PASS only covers its tested behavior and exact revision; subsequent relevant changes invalidate earlier verification evidence. Never automatically enable E2E or destructive operations against a Homebox instance that holds real data. Only a disposable instance, such as the one in CI, may run them unattended.

## Pull Request Gate

`master` accepts changes only through pull requests. The `Build and test` and `Homebox E2E` checks (`.github/workflows/ci.yml`) must pass before a merge. `Build and test` runs the same command as a local verification:

```powershell
npm run check
```

The command stops at the first failing step:

| Step | Script | Catches |
|---|---|---|
| Build | `npm run build` | Type errors, unused code and implicit returns in `src/` |
| Test types | `npm run typecheck` | Type errors in `src/` and `tests/`, including the E2E files |
| Lint | `npm run lint` | Unhandled promises, non-exhaustive `switch`, explicit `any` (oxlint, `.oxlintrc.json`) |
| Unused code | `npm run unused` | Unused files, exports and dependencies (knip, `knip.json`) |
| Tests and coverage | `npm run test:coverage` | Behavior covered by the mocked integration tests, and coverage below the thresholds |

The checks run on Node.js 24, the oldest supported version. `Build and test` then repeats `npm test` on Node.js 26, the version of the Docker image, and `Homebox E2E` uses only that version. When the `Dockerfile` moves to another major version, change `ci.yml` too.

`Homebox E2E` runs `npm run test:e2e` against a disposable Homebox v0.27.1 container. It covers behavior that a mock cannot prove, such as which request keys Homebox really stores.

## Coverage Gate

`npm run check` measures the coverage of `src/` during the integration tests and fails when it drops below a threshold in `vitest.config.ts`. There is one threshold for the whole code and one per file, so a well tested file cannot hide a drop in another one. `src/index.ts`, `src/stdio.ts` and `src/heic-worker.ts` are not measured: they run only in child processes and a worker.

The thresholds are a ratchet. After a change improves coverage, raise them and commit the result:

```powershell
npm run coverage:ratchet
```

The command writes the exact percentages. Do not lower a threshold to make a change pass; add the missing test instead. A new file in `src/` needs its own entry. The HTML report is in `coverage/index.html`, and the `Build and test` job keeps it as the `coverage` artifact.

## Mutation Testing

Coverage shows which lines a test runs, not whether it would notice a wrong result. [Stryker](https://stryker-mutator.io) changes the code in small ways and runs the tests against every change. A change that no test notices is a survivor.

```powershell
npm run test:mutation
```

It mutates `config.ts`, `homebox-client.ts`, `oauth-store.ts`, `session-store.ts` and `workflows.ts`, as listed in `stryker.config.json`. A full run takes well over ten minutes. For one file:

```powershell
npm run test:mutation -- --mutate src/session-store.ts
```

The first full run scored 67% (`session-store.ts` 99%, `homebox-client.ts` 70%, `workflows.ts` 68%, `config.ts` 63%, `oauth-store.ts` 55%). No score makes the run fail.

Use it after a change to boundary or security logic. Read the survivors in `reports/mutation/mutation.html` and add a test for each one that changes behavior. Later runs reuse the results for unchanged code.

The run is local and optional, not part of `npm run check` or CI. Stryker is not a dependency of the project: `npx` fetches the pinned version, because its dependency tree had audit findings without a fix, which would fail the dependency scan of pull requests.

## Mocked Integration Tests

Run:

```powershell
npm test
```

Coverage:

- Test servers never get a port that `fetch` refuses with `bad port`: the global setup `tests/support/reserve-blocked-ports.ts` takes those ports for the whole run.
- URL normalization, and requests to a Homebox that a reverse proxy serves under a path.
- Base64 uploads (attachments, CSV and ZIP import): invalid data is rejected before any write, and all common spellings store the same bytes.
- Bulk calls read the tag and location lists once and reuse the tags and locations they create.
- Login and session registration.
- Token refresh with no double `Bearer` prefix.
- Homebox-side logout via `POST /users/logout`.
- Currency endpoint direct client/tool coverage.
- v0.27 `/entities` (including `matchAllTags`, `entityTypeIds`, `orderDirection` and the distinct `locationId`), entity attachments, maintenance, entity types and templates direct endpoint mapping.
- v0.27 group CRUD, invitations, members, statistics, group ZIP export/import, bill of materials, actions, API keys, user self/settings/password, user registration, password reset request/completion, logout-all, labelmaker, asset by asset ID, barcode lookup and QR code endpoints.
- Location listing via `/entities?isLocation=true` and `createLocation` sending the location `entityTypeId`.
- Tag CRUD (`/tags/{id}`).
- Full entity update via GET-merge-PUT preserving custom fields and tags, converting `parent` to `parentId`.
- Partial updates (`tests/integration/partial-updates.test.ts`): an edit of an attachment, tag, entity type, template, notifier, maintenance entry, collection, user or user settings keeps the fields it does not name, because Homebox clears omitted fields. An unknown ID fails before the write.
- Workflow helpers for tag resolution, location creation, item creation, bulk upsert, switching the primary photo and public URL validation.
- Workflow data-loss regressions against a stateful fake Homebox (`tests/support/fake-homebox.ts`): item matching (also across result pages and with names that contain search syntax), half-failed creation and location creation. The fake rejects request keys and query parameters that Homebox v0.27.1 would silently drop.
- Item data loss (`tests/integration/item-data-loss.test.ts`): fields that Homebox drops on create, sale dates, options of a bulk call, warnings for missing tags and locations, tags of re-imported items, and photos added with `photoIsPrimary=false`.
- Lost uploads: an upload that Homebox confirms but does not store is reported as an error, also next to parallel uploads and for file names that Homebox changes. Photo tools return their own attachment when a parallel upload uses the same name, and keep the previous primary photo when the new one cannot be confirmed.
- Collection scope: `collectionId` is sent as `X-Tenant` on every Homebox request of a call, collections stay isolated for reads, workflows, uploads and parallel calls, invalid IDs fail before any request, and account tools do not accept it.
- Workflow payload mapping accepts `purchaseTime` as an alias and emits Homebox `purchaseDate`; direct `purchaseDate` is also accepted.
- MCP endpoint API-token enforcement.
- Browser CORS allowlist: preflight answered before authentication for listed origins, no headers for other origins or when unset, and rejection of `*`, non-origin entries and allowlists without MCP auth.
- Fail-closed startup for non-local listeners without MCP auth and rejection of placeholder API tokens.
- Strict boolean settings: accepted spellings, defaults for blank values, and startup failure for anything else.
- Mandatory stable OAuth resource identifier: `HOMEBOX_MCP_PUBLIC_URL` enforced for non-loopback, proxied and direct-HTTPS setups, and its path checked against `HOMEBOX_MCP_PATH`.
- ChatGPT-style OAuth DCR + PKCE connection flow.
- OAuth-authenticated tool calls without `homebox_login` or `sessionKey`.
- Rejection of tool-level `sessionKey` override on OAuth-authenticated MCP connections.
- SSE session binding: message posts re-authenticate the bearer token, adopt the rotated Homebox session, and the stream is closed once the OAuth grant is revoked.
- OAuth client/token persistence across server restarts when `HOMEBOX_MCP_DATA_DIR` is configured.
- Atomic refresh token rotation: replay protection, rejection of concurrent rotations, rollback and retryable `503` on every unclear Homebox answer, grant revocation only on Homebox `401`, and expiry of abandoned rotation locks.
- OAuth login form: the stay-logged-in choice reaches Homebox, and an outage, throttling or missing input is not shown as a wrong password.
- OAuth token revocation: either token ends the whole connection, other connections stay valid, and a refresh that is already running does not bring the connection back.
- Web pages are rejected by a server without authentication, and the MCP endpoint answers `405` to everything except `POST`.
- Rate limits: many addresses cannot use up the MCP limit of another client.
- Session store (`tests/integration/session-store.test.ts`): capacity, eviction by Homebox user, the configured default session and token checks on registration.
- Log lines (`tests/integration/log.test.ts`): JSON on stderr, limited per event, without passwords, tokens or user names.
- Tool calls through Streamable HTTP client.
- Account, collection, notifier and other single-request tools (`tests/integration/admin-tools.test.ts`): method, path and body of the Homebox request, session refresh and logout, and the attachment resource.
- Public URL downloads (`tests/integration/public-url-download.test.ts`): blocked address ranges, DNS answers, redirects, status codes, size and content type limits, and the timeout.
- Safe messages for filesystem errors.
- Tool contracts: strict input schemas reject unknown parameters before any Homebox request, annotations match the behavior, and an error of a tool with an output schema keeps its reason.
- Merged tools (`tests/integration/merged-tools.test.ts`): the parameters choose the right Homebox endpoint, and invalid combinations fail before any request.
- Confirmation gate: destructive tools reject calls without `confirm=true` before any Homebox request, and `homebox_api_request` gates each of POST, PUT, PATCH and DELETE.
- Tool surface: every tool is listed once with a description for itself and for each parameter, a strict input schema and annotations. Descriptions and server instructions name only tools that the connection offers. The tables in `docs/API-COVERAGE.md` match the tool catalog, and no document names a tool that does not exist.
- Tool definition lint (`tests/integration/tdqs.test.ts`): see [Tool Definition Quality Score](#tool-definition-quality-score).
- Tool profiles (`tests/integration/tool-profiles.test.ts`): the exact tools per profile, the effect of read-only mode, `HOMEBOX_MCP_ALLOW_DESTRUCTIVE`, `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS` and OAuth, the include and exclude lists, and startup errors for unknown and replaced names.
- `HOMEBOX_MCP_ALLOW_DESTRUCTIVE=false` and read-only mode (`tests/integration/no-destructive.test.ts`, `read-only.test.ts`) also block requests in the Homebox client, including unusual spellings of a path.
- `HOMEBOX_MCP_ALLOW_EXTERNAL_URLS=false` (`tests/integration/external-urls.test.ts`) covers photo URLs, notifiers, ZIP import and external links. A link is not followed on download, save or comparison, while a redirect for a stored file is.
- Downloads never overwrite a file and leave no partial file behind, also after an error or a cancellation.
- Streamed attachment uploads across multiple chunks, and a clean failure when the file shrinks during the upload.
- Temporary files: cleanup only touches stale per-instance directories, user files survive with local writes disabled, concurrent instances stay isolated, photo uploads work when the local file root is not writable, source files are always closed, and a same-size source modification fails the snapshot.
- Concurrency and publication: the HEIC limiter never exceeds its limit, and a download cancelled just before publication leaves no target file.
- Result modes: `compatible` duplicates structured data as text but omits binary `base64`/`text` payloads.
- Safe filesystem/internal error mapping without absolute-path or arbitrary error-message leakage.
- Local photo root containment, size bounds, and JPEG/PNG/WebP/HEIC magic-byte validation for file/base64 sources; HEIC/HEIF input is normalized to JPEG in a worker, with pixel-limit, missing-dimensions and timeout cases, photo `filePath` uploads stream, and streamed download saves remove partial files on failure.
- SSRF rejection for private redirects, IPv4-mapped/NAT64/6to4/reserved IPv6 ranges, and canonical generic API paths.
- OAuth body limits, client/token quotas, grant-unique SSE principals, persisted legacy-principal migration, and startup/listen failures.

## Tool Definition Quality Score

[TDQS](https://tdqs.dev) rates how well tool definitions help an agent to choose and call a tool. The package `mcp-tdqs` provides two checks.

**Lint** is part of `npm test`, needs no model and no network, and covers every profile with every safety switch and with OAuth. It fails for a missing description, a description that equals the name or title, missing annotations, parameters without a description, and a tool that needs much more input than another one. The lint compares only the shape of the input, so it also reports tools whose tasks do not overlap. Such tools are listed in `COSTLY_ON_PURPOSE` in the test. Before you add a name there, check that no simpler tool does the same task. Tools without an output schema are only a note and do not fail the test.

**Score** is optional and never runs in CI. It sends the tool definitions, but no Homebox data, to a model that you choose, with one request per tool and one for the whole set. The provider may charge for them. Any OpenAI-compatible endpoint works:

```powershell
$env:TDQS_BASE_URL = "https://provider.example/v1"
$env:TDQS_API_KEY = "<key>"
$env:TDQS_MODEL = "<model>"
npm run score:tdqs
```

The command rates the `standard` profile, or the one in `HOMEBOX_MCP_TOOL_PROFILE`, and fails below tier B. Compare results only when they come from the same model.

## Real E2E

### Disposable Instance

This is what CI runs. Start a throwaway Homebox on any Docker host:

```bash
docker run -d --name homebox-e2e -p 7745:7745 \
  -e HBOX_AUTH_API_KEY_PEPPER=disposable-instance-not-a-secret \
  -e HBOX_AUTH_RATE_LIMIT_ENABLED=false \
  -e "HBOX_DATABASE_SQLITE_PATH=/data/homebox.db?_pragma=busy_timeout=10000&_pragma=journal_mode=WAL&_fk=1&_time_format=sqlite&_txlock=immediate" \
  -e HBOX_OPTIONS_ALLOW_REGISTRATION=true \
  ghcr.io/sysadminsmedia/homebox:0.27.1
```

Then run all suites against it:

```powershell
$env:HOMEBOX_E2E = "1"
$env:HOMEBOX_E2E_DESTRUCTIVE = "1"
$env:HOMEBOX_E2E_URL = "http://127.0.0.1:7745"
npm run test:e2e
```

`HOMEBOX_E2E_URL` takes precedence over `HOMEBOX_TEST_ACCESS_FILE`. Every suite registers its own new user there and leaves it behind, so never point it at an instance with real data.

With its default SQLite settings Homebox v0.27.1 fails at random with `database is locked` when writes overlap, also with its own background work: a request gets 500, or an attachment upload gets 201 although the file is not stored. `_txlock=immediate` in `HBOX_DATABASE_SQLITE_PATH` makes such writes wait for each other. The suites also run one after another on purpose, so that an instance without this setting fails less often.

The workflow suite (`tests/e2e/homebox-workflows.e2e.test.ts`) runs only in this mode. It checks location creation, item workflows in a second collection, repeated bulk imports, half-failed creation, partial edits, custom fields, the primary photo, bulk actions and collection deletion.

### Existing Account

Run against a Homebox v0.27.x test instance:

```powershell
$env:HOMEBOX_E2E = "1"
$env:HOMEBOX_TEST_ACCESS_FILE = "C:\path\to\HomeboxAiHelper\.test-access"
npm run test:e2e
```

The default E2E is read-only:

- Starts Homebox MCP HTTP server on an ephemeral local port.
- Connects through MCP Streamable HTTP.
- Verifies MCP endpoint auth failure without token.
- Logs into Homebox with credentials from `.test-access`.
- Refreshes token.
- Reads status, collections/groups, items (via `/entities`), item detail, locations, tags, custom fields, custom field values for one existing field. The item detail test is skipped when the account has no item.
- Reads maintenance log (default `status=both`), notifiers list, entity templates list.
- Verifies the shape of the v0.27 entity types, currencies and statistics. With `HOMEBOX_E2E_URL` and `HOMEBOX_E2E_DESTRUCTIVE=1` the suite first adds an item of its own, and also checks that item in the lists and statistics.
- Verifies generic `homebox_api_request`.
- Verifies bad session handling.

Write and OAuth coverage:

```powershell
$env:HOMEBOX_E2E_DESTRUCTIVE = "1"
npm run test:e2e
```

- Write suite (`HOMEBOX_E2E_DESTRUCTIVE=1`): creates uniquely named items, checks that an uploaded file is saved back unchanged, that purchase details are stored and that deletion needs `confirm=true`, and cleans up in `afterAll`. Use a dedicated test account or disposable instance.
- OAuth suite (`HOMEBOX_E2E=1`): a rejected password, dynamic client registration, consent, PKCE token exchange, a tool call with the issued token, token refresh and revocation.

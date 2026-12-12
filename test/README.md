# Backend regression tests

This directory organizes regression tests by functionality and serves as the starting point for future coverage. MIME and input-format edge cases belong in the relevant business module; shared file-type and extension rules have their own suite to avoid duplicate assertions.

**Whenever test files, cases or helpers are added, removed, renamed or changed, update this README in the same PR.** Review the affected module descriptions, coverage, limits and execution instructions against the final behavior. This also applies to changes in helpers or CI checks. Review the code and overview together; unrelated wording changes do not replace checking their accuracy.

## Running the checks

Use Node.js 22 and the repository's existing Mocha setup from the main repository root:

```sh
npm ci
npm test
npm run test:registry
npm run test:server
npx --no-install wrangler pages functions build functions --outdir data/ci-pages-build
```

`npm test` and `npm run test:registry` require neither a running server nor cloud credentials. Tests use isolated in-memory databases and storage doubles. Worker configuration tests run a copy of the generator in a temporary directory and remove it after each test. Registry tests use temporary Git repositories, a local HTTP server, injected Registry responses and the system tar command; they do not publish packages or contact the public Registry. The checks do not read or write application data in `data/` or contact real storage services.

Run a single module or filter by a test name:

```sh
npm test -- test/upload.test.js
npm test -- test/read.test.js
npm test -- test/delete.test.js
npm test -- test/update.test.js
npm test -- test/update.test.js --grep "rename"
```

The current Mocha entry point automatically loads `.js` test files directly inside `test/`. Files in `helpers/` are not standalone suites; `smoke/serverImports.mjs`, `smoke/workerEntry.mjs` and `smoke/serverHeaders.mjs` run separately through `npm run test:server`. Registry packaging tests use Node's test runner through `npm run test:registry`. When adding suites in subdirectories, update test discovery and confirm CI finds them.

### Testing the frontend CDN locally

The switch is in **Page settings → Global settings → Frontend asset CDN**; save it to enable. The normal Pages start script regenerates this checkout's manifest. If Git identity is unavailable, it discards any stale manifest and still starts the local server. By default, only a clean, published build with the same full commit and frontend digest is eligible. Set `ASSET_CDN_DEV_MODE=preview` in the backend root's local `.dev.vars` file and restart the Pages dev server to test injecting the official frontend package config into SPA `index.html`.

To test an unpublished frontend, run `pnpm run start:cdn-mock` and, in another terminal, `pnpm run start --binding "ASSET_CDN_DEV_BASE=http://127.0.0.1:9000"`. Alternatively, point the binding at a **trusted** HTTPS directory containing the same build's `js/`, `css/`, `fonts/`, `img/` and `static/` folders. This runs scripts from that origin in the local app. Restart the local app when changing directories. The provider's image capability still applies; the provider does not replace the test URL. Both dev overrides require enabling and saving the switch, and neither is accepted in production.

With the browser cache disabled, check that an individual 404 or 503 on a route's JS or CSS loads the same filename from the site root without a document reload. Test both failures together as well as blocked fonts and missing built-in images. A failure on both origins must stop rather than retry indefinitely. The override tests resource loading, not official package identity or the real providers' policies.

With the switch on, **CDN provider** offers the same choices in strict and preview modes:

- **jsDelivr (automatic)** is the default for new and existing installs.
- **[JSDMirror](https://github.com/jsdmirror/JSDMirror)** is an independent Chinese mirror. Browsers fetch scripts, stylesheets, fonts and bundled images directly from `cdn.jsdmirror.com`.
- **ZStatic** [requires a filed website](https://www.zstatic.net/) and [limits which content types its npm endpoint serves](https://www.zstatic.net/guide/tech/unpkg-supported-filetypes/). Scripts, stylesheets and fonts can use ZStatic; bundled images and other unsupported types are served from the deployment's own `frontend-dist/` (`images: false`).
- **jsDelivr / Fastly, Gcore, TestingCF and Quantil** are optional, explicitly labeled test endpoints. [jsDelivr does not consider them production-ready](https://github.com/jsdelivr/jsdelivr/issues/18656#issuecomment-3138941560). Selecting one changes only the CDN host; strict mode still requires a matching official build.

Turning the switch off hides the selector and retains the preference. Switching providers neither enables delivery by itself nor changes the pinned build. For **every** provider, including in preview, the deployment serves its own SPA `index.html` with `window.__SANYUE_ASSET_CDN__` injected at the `<!--__SANYUE_ASSET_CDN__-->` marker (`Cache-Control: no-store`). Static assets (`/js/`, `/css/`, `/fonts/`, `/img/`) are not intercepted or redirected by the backend; browsers connect directly to the injected CDN base and automatically fall back to same-origin paths on load error. When testing a different build in preview, use matching bundles for end-to-end testing; filenames referenced by a local-only build may not exist in the pinned package.

For a production Pages Git deployment, set the build command to `node .github/workflows/scripts/build-info.mjs --write-manifest` and the output directory to `frontend-dist`. The project Worker deployment workflow and official Docker image already generate the same manifest. Without a valid deployment manifest the site continues to serve its own assets. Registry and live CDN access are not required for the automated tests.

## Module overview

| Module | Test file | Production entry points | Covered behavior |
| --- | --- | --- | --- |
| Frontend asset CDN | [assetCdn.test.js](assetCdn.test.js) | Page settings, SPA HTML injection and build identity | Manual enablement, strict pins, local-only preview and `ASSET_CDN_DEV_BASE` mock mode, optional jsDelivr test endpoints in both modes, injecting `window.__SANYUE_ASSET_CDN__` (including `images: false` for ZStatic) into SPA HTML at the placeholder marker with `Cache-Control: no-store`, leaving static assets, API, uploaded/static HTML, non-marker HTML, HEAD and POST responses untouched without querying KV or upstream registries, provider validation and legacy saves. Uses in-memory settings and a fake registry; the Worker smoke test also exercises the asset binding with an active pin. |
| Build identity | [buildInfo.test.js](buildInfo.test.js) | `.github/workflows/scripts/build-info.mjs`, `.github/workflows/scripts/build-manifest.mjs` | Shared strict SemVer/manifest validation, including leading-zero versions and numeric SHA prefixes; complete commit and 20-character build ID mapping; deterministic frontend asset digest excluding the generated manifest; manifest and GitHub Actions output generation; dev-only fallback when no commit is available |
| Registry package publication | [prepare-registry-package.test.mjs](registry/prepare-registry-package.test.mjs), [check-registry-version.test.mjs](registry/check-registry-version.test.mjs) | `.github/workflows/scripts/prepare-registry-package.mjs`, `.github/workflows/scripts/check-registry-version.mjs` | Shared fixed build-manifest schema; frontend-only staging whitelist, minimal package metadata, source/staged digest validation and hidden manifest inclusion; rejection of existing staging directories without deleting their contents; exact Registry-version handling for unpublished, matching and conflicting builds (including short-SHA collisions) without contacting the public Registry |
| Assets tag ordering | [assets-tag.test.mjs](registry/assets-tag.test.mjs) | `.github/workflows/scripts/select-assets-version.mjs` | Git first-parent ordering, late builds and tag repair on rerun. A simulated clock covers recovery from several minutes of Registry visibility lag, backoff capped at one minute, and the ten-minute cutoff for inconsistent metadata. Off-main builds are rejected. |
| Registry archive validation | [archive.test.mjs](registry/archive.test.mjs) | `.github/workflows/scripts/verify-registry-archive.mjs` | Real tar fixture entry/asset-byte and semantic package metadata validation, hidden manifest inclusion and rejection of extra backend files, missing files or changed bytes; only a verified archive produces a path for the publish step. Fixtures use tar and a simulated pack result, not npm publish |
| Upload | [upload.test.js](upload.test.js) | `functions/upload/` | Upload permissions and IP blocking; directory cleanup and original-name collision avoidance; R2/S3/WebDAV types and metadata; Telegram special formats and compression settings; R2/S3 multipart initialization, upload and completion; HuggingFace direct upload and commit; opt-in object responses and default arrays for ordinary uploads and R2/S3 chunk completion, including URL/expiry fields and unchanged authentication errors |
| Upload format restrictions | [uploadFormat.test.js](uploadFormat.test.js), [upload.test.js](upload.test.js) | `utils/uploadFormat.js`, `api/manage/sysConfig/upload.js`, `functions/upload/` | Disabled defaults; whitelist/blacklist, case normalization, compound suffixes and extensionless files; settings validation and preservation during channel saves; ordinary upload rejection before storage, allowed uploads, chunk initialization and existing-session checks, HuggingFace URL/commit rejection, with MIME unable to override filename rules |
| Worker deployment configuration | [workerConfig.test.js](workerConfig.test.js) | `deploy/worker/generate-toml.js` | Default output preservation; root scalars, nested tables and escaping; bindings, variables, secrets and cleanup Cron preservation; fork compatibility for custom variables named APP_VERSION, APP_COMMIT_SHA, APP_BUILD_ID, APP_BUILD_DIRTY, ASSET_PACKAGE_VERSION and FRONTEND_DIST_SHA256; managed-key, array, null and invalid JSON/number/Unicode rejection before output; custom values excluded from generator logs |
| Reading and querying | [read.test.js](read.test.js) | `functions/file/`, `api/manage/list.js`, `random/` | R2 GET/HEAD/Range and response types; invalid IDs and missing records; external redirects; administrator preview permissions and private caching; listing directory boundaries, pagination, recursion, counts, search and type filters; random-image `content=` compatibility |
| Deletion | [delete.test.js](delete.test.js) | `api/manage/delete/` | R2 deletion and idempotency, including native KV missing-record responses; single/batch/folder deletion removing the current KV expiry marker after the file record, preserving markers on storage/record failure and completing index updates on marker-delete failure; single/batch/folder existence results and missing-record index cleanup; partial failures with file and index preservation on storage errors; actual S3 object keys; batch-ID normalization, deduplication and limits; index updates and cache invalidation |
| Duplicate scan | [dedupScan.test.js](dedupScan.test.js) | `api/manage/dedup/scan` | Node capability probe; read-only content grouping and earliest valid timestamp selection; corrupt/missing index and record handling; duplicate index IDs; pending/concurrent index changes; partial reports; actual byte limits and stream cancellation; deadlines covering storage reads and hashing; release of late storage responses even when timers and the wall clock disagree |
| Updates | [update.test.js](update.test.js) | `api/manage/metadata/`, `rename/`, `move/` | Editable metadata fields, preservation of existing data and removal of historical credentials; R2 rename and moves between folders or to root; collisions and invalid requests; source preservation on copy failure; legacy Telegram limitations; real index consistency after updates |
| Authentication and sessions | [auth.test.js](auth.test.js) | `utils/auth/`, `api/manage/_middleware.js` | Old/new password formats, administrator/user separation and unconfigured authentication; token permissions and expiry; authCode sources and precedence; session validity, cookies, TTL and logout; management permission mapping, preflight and caching policies |
| Image processing | [imageProcessing.test.js](imageProcessing.test.js) | `functions/file/imageTransform.js` | Parameter validation, processor format support, historical generic types, original-image fallback, input formats and output headers |
| AI tags | [ai.test.js](ai.test.js), [aiUpload.test.js](aiUpload.test.js) | `api/manage/ai/tags.js`, `utils/ai/`, `upload/uploadTools.js`, `utils/storage/`, `utils/tagService.js` | Manual preview validation; opt-in automatic tagging from actual multipart bytes or configured storage; R2, S3 keys, Telegram/Discord ordered chunks, private HuggingFace and WebDAV; signatures, actual streamed-byte limits, abort propagation and late-body cancellation; disabled, failed, empty and stale-result isolation; shared read/inference deadline and pending index results |
| Shared file-type rules | [fileTypes.test.js](fileTypes.test.js) | `utils/mimeTypes.js` | MIME normalization, case-sensitive parameters, explicit-type precedence, extension inference, unknown/ambiguous extensions and random-image keywords versus strict classification |
| D1 adapter | [database.test.js](database.test.js) | `utils/d1Database.js` | Settings listing pagination with cursors on the real adapter over the Docker SQLite shim |
| File expiry | [expiry.test.js](expiry.test.js) | `utils/fileExpiryHelpers.js`, `utils/fileExpiryService.js`, `api/manage/expiry.js`, `api/manage/metadata/`, `utils/databaseAdapter.js`, `file/`, `api/manage/sysConfig/upload.js`, `api/manage/sysConfig/others.js`, `api/userConfig.js`, `deploy/worker/workerCache.js`, `deploy/server/expiryCleanup.js` | Option parsing and upload-settings validation; channel-only saves preserving expiry, and Other Settings neither exposing nor supplying expiry defaults; the support signal and options published to clients; backend-decided upload expiry and the WebDAV exemption; expired-file 404, private caching capped at one hour and ETag/304 revalidation for GET and HEAD; the real Worker cache function with the file route's check over the KV adapter (missing keys in Cloudflare's `{ value: null }` shape), covering permanent files later given an expiry, expired and deleted files; cleanup on SQLite through the expression index (query plan checked) and on KV through markers written by the real adapter before each record (a failed marker write leaves no record): grace period, per-file recheck against renewals and replacements after the due list was read, record deletion conditional on expiry and upload time, channels that report a failed deletion without throwing, Discord and HuggingFace treating only an already-missing message or file as deleted (Unknown Message, EntryNotFound) while other 404s such as a missing channel or repository still fail, per-file failure isolation with deferred retries so failing files do not block later ones, one deletion per file when a metadata write restored its original marker after a deferral, index removal before deletion with retry when the index or a marker write fails, stale markers after moves, permanent changes and extensions; batch sizing; the cleanable count excluding deferred files and counting each file once; HuggingFace uploads refusing invalid expiry options before committing; the internal retry time kept out of management views and backups; administrator expiry edits removing the previous KV marker only after a successful save, unchanged-expiry preservation, write/delete failure handling and indexed-database exclusion; CDN purge when the expiry moves earlier, refusal to edit expired files, marker writes on move and backup exclusion; opportunistic cleanup on Pages only through the root middleware and explicit runtimes for the Worker and Docker background entries |
| Deployment runtime and response headers | [runtime.test.js](runtime.test.js) | `_middleware.js`, `api/userConfig.js`, `utils/projectHeaders.js`, `frontend-dist/_headers` | Pages default and Node/Worker adapter markers; configured environment values cannot override the platform; frontend runtime field; fixed project headers, immutable redirects, streamed binary/range responses, cache/CORS headers, multiple cookies, null-body statuses, native Response normalization, idempotence and static header rules |
| Server imports | [smoke/serverImports.mjs](smoke/serverImports.mjs) | Main routes above and `functions/dav/` | Unmodified route imports and handler exports through the production loader |
| Worker entry | [smoke/workerEntry.mjs](smoke/workerEntry.mjs) | Generated `deploy/worker/index.js` | Requests through the real routes, middleware and Worker cache path on SQLite-backed D1: a cached permanent file given an expiry, ETag revalidation, expired GET/HEAD; the `scheduled` handler deleting a due file. Fixed project headers on route responses, legacy cache hits (GET/HEAD), static asset fallback and adapter 404/405 responses. Cache API, ASSETS and R2 are doubles |
| Server response headers | [smoke/serverHeaders.mjs](smoke/serverHeaders.mjs) | `deploy/server/index.js` | Real Node server in a temporary checkout with isolated SQLite/R2 directories and a random local port: HTML, SPA fallback, static GET/HEAD, API and adapter-generated 404/405/500 responses; fixed headers without reading or modifying the working checkout’s data |

Business paths in the table are relative to `functions/`, except those already starting with `functions/`. Extend the relevant suite when changing one feature. A substantial independent feature can have its own module; add its entry points, scope and boundaries here instead of accumulating unrelated behavior in one file.

### Current coverage limits

- Upload tests cover the channel behavior listed above, not every channel's rate limits, retries, interruption recovery or automatic failover.
- File-content tests primarily cover R2. Listing tests use the real index and management API, but do not fully cover index rebuilding, corruption recovery, all tag filters or every database adapter.
- Deletion tests exercise single-file, batch and nested-folder handlers with the real KV adapter and index operations. Historical or deferred retry markers whose timestamps are absent from file metadata are left for expiry cleanup. Folder listings and storage responses are mocked; the suite does not exercise recursive listing over HTTP or every remote channel's failure semantics.
- Updates cover metadata and individual R2 renames/moves, not recursive directory moves, migrations across all channels or recovery from every intermediate failure.
- Image processing, AI and random-image tests cover the behavior listed above. Automatic-tagging tests use mocked storage/provider boundaries and real read orchestration; they do not call live providers or prove provider support for every original image format. Extend their suites when those features change.
- File-expiry cleanup is tested with R2 and a WebDAV deletion failure; other channels go through the shared `deleteStoredFile()`. The Docker timer is tested through its module with a fake scheduler, not by starting the server. Cloudflare's per-invocation subrequest limit is modelled rather than measured. The Cache API double is per process; Cloudflare's per-data-centre behaviour and real browser caches are not exercised. Concurrency is reproduced by interleaving writes at fixed points, not by parallel requests; KV's eventual consistency is not modelled.
- The server-header smoke check exercises the native Node entry over loopback HTTP, not a built Docker image. Static `_headers` rules are checked as files; hosted Cloudflare routing/header application and platform-generated error pages are not exercised by the automated suite.
- Storage requests, cache invalidation and AI calls use doubles. There are no live cloud end-to-end tests, complete Docker image startup checks, browser UI tests or production Cloudflare deployment checks.

Keep gaps explicit here until the corresponding tests exist. Passing CI does not establish that every basic capability has been verified.

## Helpers and isolation boundaries

| Helper | Purpose and limits |
| --- | --- |
| [helpers/loadFunction.js](helpers/loadFunction.js) | Replaces named imports in source modules to inject storage, configuration and other dependencies while executing real handlers. MIME and upload-format imports use the real shared utility. Recheck substitution when production imports change |
| `memoryDatabase()` | Isolated records and metadata per test; metadata reads return copies and listings sort by key. It implements only the interfaces needed by tests and does not verify KV/D1/SQLite pagination, TTL or consistency semantics |
| [helpers/context.js](helpers/context.js) | Builds requests, route parameters and environments, and collects `waitUntil` tasks. Await those tasks before asserting background results; queuing work does not establish successful completion |
| [helpers/files.js](helpers/files.js) | Creates PNG header/dimension samples for header inspection. These samples are not complete, decodable images |
| [helpers/database.js](helpers/database.js) | Real `D1Database` over the Docker SQLite shim (`better-sqlite3`, in memory) with `database/init.sql` applied. Use it when behavior depends on SQL, indexes or pagination rather than on `memoryDatabase()` |
| [helpers/management.js](helpers/management.js) | Shared deletion/update environment with the real index, metadata cleanup and management view; in-memory R2 objects, channel configuration and cache doubles. `readFiles()` awaits background tasks and queries the real index to verify final results |

Authentication tests use the real authentication core, password checks, sessions and token validation, with configuration and database access replaced. Upload/read route tests may replace authentication dependencies to exercise their own entry branches; `auth.test.js` protects the complete authentication boundary.

Isolated loading cannot detect every module-resolution issue. CI therefore also imports routes through the production server loader and builds Pages Functions. When testing a new route, add its real entry point to `smoke/serverImports.mjs` as appropriate and retain both checks.

## Extending and maintaining the suite

1. Choose a module by behavior and specify the expected result. Each case should protect a clear behavior; parameterize related boundaries and use separate files for substantial independent features.
2. Prefer real business code. Inject doubles at configuration, database, storage, cache and AI boundaries rather than replacing the core logic being tested.
3. Assert observable results, including status codes, headers, response data, persisted records, file content and indexes. For deletion/update failures, also verify that original and unrelated data are preserved.
4. Where practical, include a regression that fails before the fix and passes afterward. Retain assertions for previously correct behavior; avoid testing only the new branch or reproducing implementation logic in assertions.
5. Create independent state and restore modified globals. Do not use real credentials, production data, arbitrary fixed delays or external network dependencies. Clean up timer tasks so they cannot hold the process open.
6. **Update this README in the same PR**: module overview, coverage limits and affected helper descriptions. Changes to entry points, dependencies or execution also require updated commands and CI configuration.
7. Run the affected module, then `npm test`, `npm run test:registry` and `npm run test:server`. Also build Pages Functions when changing shared production modules, imports or build behavior. Report actual results and unverified environments in the PR.

## CI

The main repository's `.github/workflows/regression.yml` runs on PRs targeting `dev` or `main`, pushes to those branches and manual dispatches. It:

1. Installs dependencies from the lockfile.
2. Runs `npm test`.
3. Runs `npm run test:registry`.
4. Runs `npm run test:server`.
5. Builds Pages Functions.

A separate read-only job packs the checked-out `frontend-dist/` with the same npm CLI and
`.github/workflows/scripts/pack-registry-package.sh` as publication. It verifies the actual
`.tgz` file list, asset bytes, build manifest and package metadata. It runs without project
dependencies, publish credentials or OIDC write permission; it cannot publish or update `assets`.

The runner reports test counts; this document maintains functional scope rather than a fixed numeric pass criterion. CI supports code review. Changes that need real channel or deployment validation should describe that verification in the PR.

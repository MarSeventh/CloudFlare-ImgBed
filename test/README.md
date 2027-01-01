# Backend regression tests

The suite protects file operations, access controls and deployment behavior that users rely on. When changing a feature, extend its existing regression if it already exercises the affected path. Add a separate case when it can catch a different failure, such as losing a file after a partial deletion or serving an expired file from cache.

## Running the checks

From the repository root, use the latest Node.js 24 LTS patch release and the locked dependencies (`npm ci`).

| Command | What it checks |
| --- | --- |
| `npm test` | Backend routes and shared rules, database adapters, and Worker deployment configuration |
| `npm run test:edgeone` | Build the EdgeOne cloud functions and exercise routes, D1 over HTTP, upload limits, file access, and maintenance in isolation |
| `npm run test:server` | Production module imports, the generated Worker entry, and requests to the Node server over loopback HTTP |
| `npm run test:registry` | Build identity, contents of the frontend npm package, and publication decisions |
| `CF_PAGES=1 node deploy/profiles/postinstall.mjs` followed by `npx --no-install wrangler pages functions build functions --outdir data/ci-pages-build` | Verify that Pages Functions bundle without separate SQL modules |

For one module, run `npx --no-install mocha test/delete.test.js`. Use `--grep` to select a particular behavior. The main regression workflow also packs and verifies the frontend archive in a separate job without publishing it.

## What the suite covers

[Restore tests](restore.test.js) check that a normal 100-file page uses one D1 write statement and that replaying identical files writes no rows. They cover chunk manifests, metadata cleanup, directory and IP counts, settings with and without the legacy prefix, large values, partial failures, quota limits and KV expiry markers.

[Discord API tests](discordAPI.test.js) verify upload and message reads use the redirect mode supported by Cloudflare Workers, reject redirects at the API response check, and keep configured proxy routing intact.

[File summary tests](fileSummaries.test.js) compare incremental statistics with a rebuild, check rollback on libSQL, and measure D1 reads and writes through Miniflare. The overview must retain global totals without reading activity outside the selected dates. Upload IP rankings must stay accurate during backfill, renames and deletions.

The directory access tests cover upgrades from `2.8.3-1`, moderation, moves and deletion. Miniflare checks read budgets for rare and clustered blocked files in folder and recursive listings, plus write budgets for ordinary and blocked uploads. [Native file queries](nativeFileQuery.test.js) compare folder ordering, pagination and counts with KV before and after summary initialization.

The SQL migration and Worker tests verify that each database version groups its schema changes and data tasks. System Status must report the installed version through backfill, retries and completion. Status polling must reuse the existing schema check and leave each task's checkpoint version intact.

[Blocking migration tests](blockingMigrations.test.js) check that business requests pause while administrators can still sign in, check progress, and retry. [SQL migration tests](migrations.test.js) cover binding selection, concurrent workers, stale leases, quota errors, and manual retries. [KV migration tests](kvMigrations.test.js) cover cursor recovery, task ordering, write limits, and backup isolation. See the [migration guide](../database/README.md) when adding an upgrade.

| Module | Regressions to protect |
| --- | --- |
| [Authentication and sessions](auth.test.js), [upload accounts](uploadAccounts.test.js), [resource proxy](fetchRes.test.js) | Administrator and user permissions, token scopes for file queries and index maintenance, token expiry, login compatibility, session isolation and unavailable authentication storage. Exercise account-only and mixed sign-in, masked settings, legacy saves, independent revocation and session revision rotation on restore. Refuse internal proxy targets and redirects while allowing public targets |
| [Upload](upload.test.js), [format restrictions](uploadFormat.test.js), [file types](fileTypes.test.js) | Allowed uploads reach storage with the right file identity and metadata. Rejected uploads do not write. Check response formats, MIME detection and upload filters. Private HF uploads must not retry storage after a database error, and unchanged moderation results must not trigger another write. Ordinary, multipart and direct uploads respect IP recording preferences and enforce IP blocks even when recording is off. |
| [Read and list](read.test.js), [image processing](imageProcessing.test.js) | File contents and headers for GET, HEAD and Range, including S3 CDN fallback and partial, full or out-of-range responses. Directory and type filters, file counts during index updates, random-file queries, preview permissions, image conversion and fallback to the original |
| [Move, rename and edit](update.test.js), [delete](delete.test.js) | Keep storage, metadata and index entries consistent. Folder operations include unindexed descendants, exclude sibling paths and report partial failures. Verify move conflicts, copy rollback, system record protection, Discord retries, separate database and channel rate limits, missing files on Hugging Face, S3 and WebDAV, and version checks for metadata-only deletion |
| [Hugging Face repositories](huggingface.test.js) and [bucket downloads](read.test.js) | Check bucket creation, visibility for same-name buckets and datasets, confirmation before clearing history, file deletion retries and byte ranges across S3 redirects |
| [File expiry](expiry.test.js) | Upload defaults and overrides, access after expiry, cache invalidation, administrative changes and cleanup on D1/SQLite and KV. Failed deletions remain retryable; stale markers must not delete renewed or replacement files |
| [KV index](indexRebuild.test.js), [native queries](nativeFileQuery.test.js), [statistics](nativeFileStats.test.js) | Complete KV scans, stale listings during rebuilds and quota refreshes, publication conflicts, cleanup after failed writes, upload IP pagination in both time orders, filtered directory counts, quotas and trends across databases. Compare blocked files and status totals across KV, live SQL, and incremental summaries |
| [Duplicate scan](dedupScan.test.js) | Group files by content and identify which copy to keep. Report incomplete results when file changes, storage or scan limits prevent a complete comparison |
| [Image analysis](ai.test.js), [upload analysis](aiUpload.test.js) | Select the default or explicitly configured vision model, validate tags, descriptions and OCR across protocols, combine automatic requests for the same model and preserve successful uploads and existing metadata on failure or file replacement |
| [WebDAV](webdav.test.js), [D1](database.test.js) | Browser clients can preflight, authenticate and check files. Moves respect overwrite rules and preserve the destination across pages. Directory operations report partial failures. Literal prefix listing and pagination must not omit or mix records. Check file queries, upload IPs, chunk storage and settings backups on Miniflare D1. Schema preparation rejects incompatible tables before writing. Routine updates preserve legacy data, and the explicit index migration keeps files and unrelated settings across repeated runs |
| [Frontend asset CDN](assetCdn.test.js) | Verify builds before enabling, recover after upgrades, preserve the switch and provider across older clients' saves, check availability without blocking page settings, and serve original HTML when disabled or using `?local=1` |
| [Deployment behavior](runtime.test.js), [Worker configuration](workerConfig.test.js) | Runtime capabilities, response headers, Wrangler bindings, secret handling and Cron updates. Check D1 creation, exact-name reuse, explicit IDs, compatible upgrades, failure handling and skipping D1 for KV deployments |
| [EdgeOne](smoke/edgeone.mjs) | Validate project settings, sync and reuse production variables, check that builds exclude credentials, initialize an empty database and exercise cloud function routes, authentication, IP forwarding, upload limits, file access single-batch request migrations, and maintenance schedules. D1 HTTP calls use SQLite. The Makers API, libSQL endpoint and S3 storage are mocked. No live account is required. |
| [Worker entry](smoke/workerEntry.mjs), [Node server](smoke/serverHeaders.mjs) | Check the handlers in the generated route table with the production loader, exercise Worker caching and scheduled cleanup, and check HTTP responses including authenticated WebDAV HEAD/GET and full homepage delivery (CDN on/off) on SQLite and local R2. Verify that SQLite startup removes legacy snapshots |
| [Build identity](registry/build-info.test.mjs), [staging](registry/prepare-registry-package.test.mjs), [archive](registry/archive.test.mjs), [version checks](registry/check-registry-version.test.mjs), [assets tag](registry/assets-tag.test.mjs) | Package the intended frontend bytes, detect conflicting versions, and keep `assets` on the newest published build from `main` when releases finish out of order or registry metadata is delayed |

## Fixtures and limits

[Route loading](helpers/loadFunction.js) substitutes external dependencies while keeping runtime capabilities and binding selection intact. The [request context](helpers/context.js) collects background tasks. [Management fixtures](helpers/management.js) exercise the real index against in-memory objects, [database fixtures](helpers/database.js) apply the project schema to SQLite and run SQL for simulated D1 API requests, and [file fixtures](helpers/files.js) supply image header samples. Miniflare runs the D1 checks locally against the same schema.

Tests use isolated data and do not need cloud credentials. Storage, DNS, cache and AI responses are simulated; these checks do not measure provider limits or validate a hosted deployment. Use actual entry points for behavior already covered by the smoke suite. Keep load experiments, source-text assertions and exact formatting snapshots out of the routine regressions unless the format itself is a supported interface.

Update the relevant row and command here when changing coverage or test discovery.

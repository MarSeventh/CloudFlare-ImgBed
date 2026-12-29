# Database migrations

Migrations ship with each release. Deployment and runtime use the same schema checks. Each data task declares whether the application can serve requests while it runs.

## Runtime and database responsibilities

[Binding selection](binding.js) gives KV priority when both databases are configured. File operations, migration checks, and status reports use that same selection. SQL adapters can declare their provider and how they run migrations.

- `schemaAtStartup` means the deployment entry prepares the schema before serving requests. Only [local SQLite startup](sqlite.js) runs the legacy snapshot cleanup automatically.
- `migrationBatchLimit` sets the default number of background batches per request. Explicit retry and scheduled maintenance budgets take precedence. The migration store can impose a lower limit and a minimum interval between writes.
- `yieldAfterBatch()` lets a synchronous adapter release the event loop between batches.

[Runtime capabilities](../deploy/common/runtime.js) control file operations and request handling. Keep platform checks out of business routes and migration tasks.

## Register a database version

Append one entry to `sqlVersions` in [versions.js](versions.js) per upgrade. An entry can contain SQL changes, data tasks, or both. Registration order determines the upgrade order. Use a new label such as `2.8.3-1` for a follow-up to `2.8.3`. Keep released entries and task IDs stable.

The installer records each installed SQL version in `database_schema`, including versions with only data tasks. System Status displays the installed version and tracks outstanding work separately. For example, a database at `2.8.3-2` can still be processing an upload IP backfill introduced by `2.8.3-1`. Each checkpoint retains the version that introduced its task. The status endpoint reuses the existing installation check for that binding.

KV uses `kvVersions` and derives its progress from completed tasks. It has no SQL installation step.

## Change the SQL schema

1. Update [init.sql](init.sql) for new databases. To add a column to an existing table, register the compatible `ALTER TABLE` statement in `addColumns` in [structure.js](structure.js).
2. For changes to existing triggers, list their names in the new step's `refreshTriggers` so upgrades reuse the definitions in `init.sql`. For other changes, add an idempotent SQL script to [migrations/](migrations/). Start each top-level statement at the beginning of a line and indent statements inside triggers.
3. For a version with a SQL script, set its `filename` in [versions.js](versions.js) and register the literal import path in `scripts` in [structure.js](structure.js) for the runtime bundler. Leave released scripts unchanged.

The schema runner submits missing objects and outstanding scripts in one batch. Keep each script safe to rerun after an interrupted deployment.

## Extend directory filters

`file_directories` counts files in each immediate directory. Schema step [2.8.3-2](migrations/v2.8.3-2_directory_access.sql) adds the blocked count to the same row. The normal count is the difference between the two counters. Existing summaries only need a backfill for directories with blocked files. The first upgrade also scans `files` to build two partial indexes for blocked files, one for global time order and one for directory order. Ordinary uploads add no entries to these indexes.

Register a supported filter in [DIRECTORY_SCOPES](../functions/utils/database/d1/fileSummaries.js) with its count expression and matching file predicate. The predicate also selects legacy records and determines the latest matching upload in each subdirectory. Combined filters and databases awaiting summary initialization use live queries.

Keep [effectiveListType](../functions/utils/fileStatus.js), the SQL status expression, `file_facts.type` and the partial index predicates consistent. SQLite needs matching predicates to use the indexes. Update both the initialization and delta triggers when adding a counter, then verify that an upgrade, incremental updates and a rebuild produce identical counts.

## Add a data migration

Add the task to the version entry’s `tasks` array in [versions.js](versions.js). A task inherits its version from that entry. A task that supports both bindings can appear in both lists. Choose a `mode` based on whether the current code can safely read and write existing records.

| Mode | Use when | Example |
| --- | --- | --- |
| `background` | Reads and writes work throughout the upgrade. | [Backfill file query fields](migrations/v2.8.3_optimize_file_queries.js) from existing metadata. |
| `blocking` | Serving requests before conversion could corrupt data or return incorrect results. | Convert an incompatible record format before enabling new writes. |

Blocking tasks run first. Tasks within each mode run in registration order. A blocking task must work even if an earlier background task never ran. Preserve access to settings, authentication, and migration state throughout the upgrade. Account for older instances that may still serve traffic during deployment.

- Keep each task in its original version after release. Add translations for the task name in the frontend database details component.
- Implement `run(binding, cursor)` to process one batch and return `{ processed, cursor, done }`. Count only the records migrated in this batch. Resume from a cursor or use a query that excludes completed records.
- Make each batch safe to repeat. A worker can stop after committing data but before saving progress. SQL uses conditional writes to claim a batch. KV leases reduce duplicate work but cannot guarantee exclusive access.
- Leave enough database operations for the rest of the request. Throw on failure so the scheduler can back off and retry. Keep credentials and file contents out of cursors.

## When migrations run

Workers and EdgeOne deployment scripts prepare the SQL schema and attempt blocking tasks. Node prepares the schema at startup. Pages uses the [root middleware](../functions/_middleware.js) to initialize or upgrade the bound D1 database on first access. No manual SQL import is required.

If blocking work remains, each request can advance one batch. Business endpoints return `503` with `Retry-After` until the work finishes. Admin login, migration status, and retry remain available. Public reads and uploads never start background backfills.

File Manager and System Status requests can advance background tasks after admin authorization. Requests with an API token skip automatic background scheduling. Scheduled maintenance and Node startup also run tasks. Administrators can explicitly retry a failed task.

SQL stores the latest state of each data task in `database_migrations`. KV uses keys under `manage@migration@`. A completed task has status `ready`. In-memory caches only skip redundant reads for the lifetime of a binding.

## Verify the migration

Test a fresh database, upgrades across multiple releases, repeated deployments, concurrent claims, and recovery after an interrupted batch. See the [test guide](../test/README.md) for commands.

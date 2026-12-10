# @gasboost/migration

Generate and apply Google Sheets schema and data migrations from a Node.js 24+ development or deployment process. Gasboost applications keep their existing `@gasboost/table` definitions as the source of truth.

## Project configuration

Install `@gasboost/cli` as a dev dependency for the CLI, or install `@gasboost/migration` as a dev dependency for the Node.js API.

```ts
// gasboost.config.ts
import { defineGasboostConfig } from "@gasboost/cli";

export default defineGasboostConfig({
  migration: {
    source: "src/shared/tables.ts",
    out: "migrations",
  },
});
```

Both paths resolve from the project root. Point `source` at the shared module already used by production code and expose its existing table definitions as a named `tables` array.

```ts
// src/shared/tables.ts
export const tables = [employeesTable, officesTable] as const;
```

If the application needs an aggregate export, define it once in that shared module and consume it from the application and the migration tooling. The shared module must load in Node.js. Keep GAS entry points and references to GAS globals out of its import tree. The CLI uses the existing config loader and supports TypeScript path aliases.

## CLI

Run these commands from the project root. Supply the target Spreadsheet ID explicitly for every remote command.

```sh
pnpm exec gasboost migrate generate
pnpm exec gasboost migrate status --spreadsheet-id "$STAGING_SPREADSHEET_ID"
pnpm exec gasboost migrate apply --spreadsheet-id "$STAGING_SPREADSHEET_ID"
```

- `generate` compares the current physical schema with the latest local migration. It works offline and succeeds without creating a file if there are no changes.
- `status` reads the database history and current managed headers. It lists applied and pending IDs and exits nonzero on inconsistency.
- `apply` validates the local chain and the target's history and headers, then commits pending migrations in order.
- `baseline` verifies an existing database against the physical schema at an explicitly chosen migration and records that prefix in one batch. It changes only the history sheet.

For an existing database built by Bootstrap or another tool, generate and review the initial migration. Choose the migration whose schema the existing database matches exactly.

```sh
pnpm exec gasboost migrate baseline --spreadsheet-id "$STAGING_SPREADSHEET_ID" --through 0001
pnpm exec gasboost migrate apply --spreadsheet-id "$STAGING_SPREADSHEET_ID"
```

If the chosen prefix includes an `insert` or `update`, independently confirm the data changes are already present and add `--confirm-dml`. Baseline refuses databases with existing migration history.

## Files and operations

Commit `migrations/0001.ts`, `migrations/0002.ts`, and subsequent files to Git. IDs are four digits, contiguous, and start at `0001`. The ID must match the filename. Version 1 files consist of `export default` followed by a strict JSON object and a semicolon. The loader parses the JSON without running the file. Keep automated TypeScript formatters from rewriting these files with unquoted keys or trailing commas.

Each file carries its own post-migration physical schema. The generator saves that snapshot and the operations in the same file. It reads ordered column names from `schema.shape` and records an optional primary key. Initial generation creates tables. Later generation supports new tables and columns appended to existing tables. Changes to Zod types or constraints require a separate compatibility decision and an explicit backfill where needed. Table or column removal, renaming, reordering existing columns, and primary-key changes are unsupported.

Generation excludes tables with `readonly: true` from snapshots and operations. For example, a shared `tables` array can include a readonly SheetORM table owned by another service. Plain `TableDefinition` objects and tables with `readonly: false` are still included.

To add a data migration, include an explicit operation in an unapplied file or create the next sequential file. For a DML-only file, copy the preceding file's physical snapshot into its `schema`.

```ts
export default {
  "version": 1,
  "id": "0002",
  "operations": [
    {
      "type": "insert",
      "table": "employees",
      "records": [{ "id": "001", "name": "Ari", "active": true }]
    },
    {
      "type": "update",
      "table": "employees",
      "key": "001",
      "changes": { "active": false }
    }
  ],
  "schema": [
    { "name": "employees", "columns": ["id", "name", "active"], "primaryKey": "id" }
  ]
};
```

- `createTable` takes `table: { name, columns, primaryKey? }` and creates a sheet with literal headers. A sheet with the same name is a conflict.
- `addColumn` takes `table` and `column`. It adds only the header at the next position, extends the grid if needed, and requires an empty destination column. Existing values, formulas, and formatting are preserved.
- `insert` takes `table` and `records`. It appends after the last occupied row. A declared primary key must be present, nonblank, and unique within the input and the database. Keyless inserts require at least one nonblank value per record.
- `update` takes `table`, `key`, and `changes`. It locates an existing unique primary key and writes only the listed cells. Unknown columns, missing keys, duplicate keys, and primary-key updates are rejected.

Values are strings, finite numbers, booleans, or `null` for a blank cell. Strings beginning with `=` are stored as text. Convert dates or richer values to the cell representation your application expects. Historical migrations are validated against their own physical schema. A checksum covers the ID, format version, ordered operations and values, and resulting schema using SHA-256 over compact JSON with sorted object keys and preserved array order. Edit applied schemas and data through a new migration file.

### Moving a previously managed table to readonly

`apply` uses the saved migration files. Pending operations for a table still run even if the source now marks it `readonly: true`. If the last saved snapshot includes that table, `generate` reports an unsupported table removal when it compares the snapshot with the newly filtered schema.

1. Pause migration runs and use the original files with `status` to check every target that uses the chain. Identify the first migration that introduces the table.
2. If that migration is pending everywhere, keep the applied prefix and revise only the unapplied suffix. Remove the table's operations and snapshot entries throughout the suffix, discard empty migrations, and keep IDs and filenames contiguous. Preserve pending changes for managed tables and verify the revised chain on staging before applying it.
3. If that migration is already applied anywhere, archive the existing files and target Spreadsheet together, including its history sheet. Point `migration.out` at a new directory and generate a schema-only `0001` matching the writable headers already deployed. Test the cutover on a copy of the Spreadsheet. Remove the copied `__gasboost_migrations` sheet from the copy only, run `baseline --through 0001` against the copy, and verify the new chain with `status`. Use the verified target with the new chain. Preserve the readonly sheet and its data, and carry forward any pending schema and data changes for writable tables in the new chain before applying them.

## Node.js API

```ts
import { generate, loadMigrations, status, apply, baseline } from "@gasboost/migration";
import { tables } from "./src/shared/tables.js";

const directory = "migrations";
const generated = await generate({ tables, directory });
const migrations = await loadMigrations(directory);
const target = { spreadsheetId: "YOUR_SPREADSHEET_ID", migrations };

const report = await status(target);
if (report.state === "inconsistent") throw new Error(report.reason);
const applied = await apply(target);
```

- `generate({ tables, directory })` returns `{ path, migration }` or `null`.
- `loadMigrations(directory)` returns validated migrations. A new directory represents an empty chain.
- `status(target)` returns `{ state: "consistent", applied, pending }` or `{ state: "inconsistent", reason }`. Invalid definitions and read/authentication failures throw.
- `apply(target)` returns the history entries committed during that call.
- `baseline({ ...target, through: "0001", confirmDml: true })` records history through that ID and returns the new history entries. Omit `confirmDml` for a schema-only prefix.

`target.client` is optional and accepts an authenticated Google Sheets v4 client or a test client implementing the exported `SheetsClient` interface. Injected clients must honor the disabled retry option for writes. When omitted, the library uses ADC with the Sheets OAuth scope. The migration package can be used directly without the CLI or `gasboost.config.ts`.

## Authentication and environments

Enable the Google Sheets API in the Google Cloud project that supplies credentials. For local user ADC, use a Desktop OAuth client and request the Sheets scope. Store the OAuth client file outside the repository. [Google ADC setup](https://cloud.google.com/docs/authentication/set-up-adc-local-dev-environment)

```sh
gcloud auth application-default login \
  --client-id-file="$GASBOOST_OAUTH_CLIENT_FILE" \
  --scopes=https://www.googleapis.com/auth/spreadsheets
```

For CI, configure Workload Identity Federation and impersonate a deployment service account. On GitHub Actions, for example, grant the job `id-token: write` and configure the Google Cloud authentication action with `workload_identity_provider`, `service_account`, and `export_environment_variables: true`. The action supplies ADC through `GOOGLE_APPLICATION_CREDENTIALS`. On Google Cloud, an attached service account can provide ADC. [Google GitHub Actions authentication](https://github.com/google-github-actions/auth)

Use different Spreadsheet IDs and principals for staging and production. Give the service account editor access only to the intended spreadsheet, subject to Workspace sharing policy and protected ranges. Keep credential files, private keys, and refresh tokens out of the config, migration files, repository, and logs.

## Running and recovering migrations

Use one migration runner per spreadsheet. Pause application and manual writes during `apply` and `baseline`. Sheets batches are atomic, but the preflight reads and subsequent batch do not form an isolated transaction. A GAS ScriptLock does not coordinate REST API writes. In CI, serialize deployments by environment and apply migrations after the build and tests succeed, before deploying compatible GAS code. [Sheets batch update](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/batchUpdate)

The reserved `__gasboost_migrations` sheet stores literal `id`, `checksum`, and UTC `appliedAt` columns. Do not edit it manually or include it in the application's table definitions. Every migration writes its changes and history entry in one `spreadsheets.batchUpdate`. The first batch also creates the history sheet if needed. A failed batch stops later migrations, while successful earlier batches remain committed.

After a timeout or lost connection, confirm the request has finished before retrying. Run `status` and check the history and schema. Once the outcome is known, `apply` skips committed files and processes any remaining ones. Investigate manually if the outcome or a history inconsistency cannot be resolved. A write batch is limited to 2 MB in this library. If an unapplied migration exceeds the batch size or hits Sheets execution limits, confirm it did not commit and split the unapplied work into smaller files. [Sheets API limits](https://developers.google.com/workspace/sheets/api/limits)

Direct REST writes bypass SheetORM caches, record versioning, RLS/CLS, AfterCommitHook, and RTDB synchronization. Include cache invalidation and replica resynchronization in the consumer's deployment procedure when migrating business data. Existing Bootstrap and the fake/test database setup can continue to use `SheetDB.migrate()`.

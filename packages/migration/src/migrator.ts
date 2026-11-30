import {
  checksum,
  HISTORY_SHEET,
  isKey,
  validateMigrations,
  type CellValue,
  type Migration,
  type PhysicalSchema,
  type PhysicalTable,
} from "./schema.js";
import {
  BatchPlan,
  cellValue,
  connect,
  lastUsedRow,
  occupied,
  type Sheet,
  type SheetsClient,
} from "./sheets.js";

const HISTORY_COLUMNS = ["id", "checksum", "appliedAt"] as const;

export interface Target {
  readonly spreadsheetId: string;
  readonly migrations: readonly Migration[];
  readonly client?: SheetsClient;
}

export interface AppliedMigration {
  readonly id: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

type CheckedMigration = Migration & { readonly checksum: string };

export type MigrationStatus =
  | {
      readonly state: "consistent";
      readonly applied: readonly AppliedMigration[];
      readonly pending: readonly string[];
    }
  | { readonly state: "inconsistent"; readonly reason: string };

function verifyHeader(sheet: Sheet, columns: readonly string[]) {
  const header = sheet.rows[0] ?? [];
  if (
    !sheet.grid ||
    columns.some(
      (name, index) => header[index]?.userEnteredValue?.stringValue !== name,
    ) ||
    header.slice(columns.length).some(occupied)
  ) {
    throw new Error(
      `Header or sheet type mismatch in "${sheet.name}". Expected columns: ${columns.join(", ")}.`,
    );
  }
}

function readHistory(
  plan: BatchPlan,
  migrations: readonly CheckedMigration[],
): AppliedMigration[] {
  const history = plan.get(HISTORY_SHEET);
  if (!history) return [];
  if (history.name !== HISTORY_SHEET)
    throw new Error(`Invalid history sheet name "${history.name}".`);
  verifyHeader(history, HISTORY_COLUMNS);
  const entries: AppliedMigration[] = [];
  const last = lastUsedRow(history.rows);
  for (let index = 0; index < last; index++) {
    const row = history.rows[index + 1] ?? [];
    const id = row[0]?.userEnteredValue?.stringValue;
    const hash = row[1]?.userEnteredValue?.stringValue;
    const appliedAt = row[2]?.userEnteredValue?.stringValue;
    const expected = migrations[index];
    if (!expected || id !== expected.id) {
      throw new Error(
        `Migration history row ${index + 2} does not match the local order. Expected ${expected?.id ?? "no entry"}, found ${id ?? "a blank or invalid ID"}.`,
      );
    }
    if (hash !== expected.checksum)
      throw new Error(`Migration ${id} has a checksum mismatch.`);
    if (
      !appliedAt ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(appliedAt) ||
      !Number.isFinite(Date.parse(appliedAt)) ||
      new Date(appliedAt).toISOString() !==
        (appliedAt.length === 20
          ? appliedAt.replace("Z", ".000Z")
          : appliedAt) ||
      row.slice(3).some(occupied)
    ) {
      throw new Error(`Invalid history row for migration ${id}.`);
    }
    entries.push({ id, checksum: hash, appliedAt });
  }
  return entries;
}

function verifySchema(
  plan: BatchPlan,
  schema: PhysicalSchema,
  latest: PhysicalSchema,
): void {
  const expected = new Map(schema.map((table) => [table.name, table]));
  for (const table of latest) {
    const sheet = plan.get(table.name);
    const version = expected.get(table.name);
    if (version) {
      if (!sheet || sheet.name !== table.name)
        throw new Error(`Missing managed sheet "${table.name}".`);
      verifyHeader(sheet, version.columns);
    } else if (sheet) {
      throw new Error(
        `Sheet "${sheet.name}" already exists before its createTable migration. Check its history or baseline the existing database explicitly.`,
      );
    }
  }
}

function keyedRows(sheet: Sheet, table: PhysicalTable, keyColumn: string) {
  const keys = new Map<Exclude<CellValue, null>, number>();
  const column = table.columns.indexOf(keyColumn);
  sheet.rows.forEach((row, index) => {
    if (index === 0 || !row.slice(0, table.columns.length).some(occupied))
      return;
    const key = cellValue(row[column]);
    if (!isKey(key))
      throw new Error(
        `Missing or invalid primary key in "${table.name}" at row ${index + 1}.`,
      );
    if (keys.has(key))
      throw new Error(
        `Duplicate primary key in "${table.name}" at row ${index + 1}.`,
      );
    keys.set(key, index);
  });
  return keys;
}

function planMigration(
  plan: BatchPlan,
  previous: PhysicalSchema,
  migration: Migration,
) {
  const tables = new Map(previous.map((table) => [table.name, table]));
  for (const operation of migration.operations) {
    if (operation.type === "createTable") {
      plan.create(operation.table.name, operation.table.columns);
      tables.set(operation.table.name, operation.table);
      continue;
    }
    // The local chain has already been validated against the preceding schema.
    const table = tables.get(operation.table)!;
    const sheet = plan.get(table.name)!;
    switch (operation.type) {
      case "addColumn": {
        verifyHeader(sheet, table.columns);
        const column = table.columns.length;
        if (sheet.rows.some((row) => occupied(row[column]))) {
          throw new Error(
            `Cannot add "${operation.column}" to "${table.name}": destination contains values or formulas.`,
          );
        }
        plan.write(sheet, 0, column, [[operation.column]]);
        tables.set(table.name, {
          ...table,
          columns: [...table.columns, operation.column],
        });
        break;
      }
      case "insert": {
        if (table.primaryKey !== undefined) {
          const keys = keyedRows(sheet, table, table.primaryKey);
          for (const record of operation.records) {
            const key = record[table.primaryKey]!;
            if (key !== null && keys.has(key))
              throw new Error(
                `Insert would duplicate a primary key in "${table.name}".`,
              );
          }
        }
        const rows = operation.records.map((record) =>
          table.columns.map((column) =>
            Object.hasOwn(record, column) ? record[column]! : null,
          ),
        );
        plan.write(sheet, lastUsedRow(sheet.rows) + 1, 0, rows);
        break;
      }
      case "update": {
        const row = keyedRows(sheet, table, table.primaryKey!).get(
          operation.key,
        );
        if (row === undefined)
          throw new Error(
            `Update did not find its primary key in "${table.name}".`,
          );
        for (const [column, value] of Object.entries(operation.changes)) {
          plan.write(sheet, row, table.columns.indexOf(column), [[value]]);
        }
        break;
      }
    }
  }
}

function recordHistory(
  plan: BatchPlan,
  migrations: readonly CheckedMigration[],
  prefixLength: number,
): AppliedMigration[] {
  const history =
    plan.get(HISTORY_SHEET) ?? plan.create(HISTORY_SHEET, HISTORY_COLUMNS);
  const appliedAt = new Date().toISOString();
  const entries = migrations.map(({ id, checksum }) => ({
    id,
    checksum,
    appliedAt,
  }));
  plan.write(
    history,
    prefixLength + 1,
    0,
    entries.map((entry) => [entry.id, entry.checksum, entry.appliedAt]),
  );
  return entries;
}

async function prepare(target: Target) {
  const migrations = validateMigrations(target.migrations).map((migration) => ({
    ...migration,
    checksum: checksum(migration),
  }));
  const latest = migrations.at(-1)?.schema ?? [];
  const connection = await connect(target.spreadsheetId, target.client);
  const read = async () =>
    new BatchPlan(
      await connection.read([HISTORY_SHEET, ...latest.map(({ name }) => name)]),
    );
  return { migrations, latest, read, connection };
}

export async function status(target: Target): Promise<MigrationStatus> {
  const { migrations, latest, read } = await prepare(target);
  const plan = await read();
  try {
    const applied = readHistory(plan, migrations);
    verifySchema(plan, migrations[applied.length - 1]?.schema ?? [], latest);
    return {
      state: "consistent",
      applied,
      pending: migrations.slice(applied.length).map(({ id }) => id),
    };
  } catch (error) {
    return { state: "inconsistent", reason: (error as Error).message };
  }
}

export async function apply(
  target: Target,
): Promise<readonly AppliedMigration[]> {
  const { migrations, latest, read, connection } = await prepare(target);
  const applied: AppliedMigration[] = [];
  let expectedCount: number | undefined;
  let plan = await read();
  for (;;) {
    const history = readHistory(plan, migrations);
    if (expectedCount !== undefined && history.length !== expectedCount) {
      throw new Error(
        "Migration history changed unexpectedly between batches.",
      );
    }
    const previous = migrations[history.length - 1]?.schema ?? [];
    verifySchema(plan, previous, latest);

    const migration = migrations[history.length];
    if (!migration) return applied;
    planMigration(plan, previous, migration);
    const entries = recordHistory(plan, [migration], history.length);
    await connection.commit(plan.requests, `Migration ${migration.id}`);
    applied.push(...entries);

    expectedCount = history.length + 1;
    if (expectedCount === migrations.length) return applied;
    plan = await read();
  }
}

export async function baseline(
  target: Target & {
    readonly through: string;
    readonly confirmDml?: boolean;
  },
): Promise<readonly AppliedMigration[]> {
  const { migrations, latest, read, connection } = await prepare(target);
  const through = migrations.find(({ id }) => id === target.through);
  if (!through)
    throw new Error("Baseline must specify an existing migration ID.");
  const prefix = migrations.slice(0, migrations.indexOf(through) + 1);
  if (
    target.confirmDml !== true &&
    prefix.some(({ operations }) =>
      operations.some(({ type }) => type === "insert" || type === "update"),
    )
  ) {
    throw new Error(
      "Baseline includes DML. Confirm that its data changes are already present.",
    );
  }
  const plan = await read();
  if (readHistory(plan, migrations).length > 0)
    throw new Error(
      "Cannot baseline a spreadsheet with existing migration history.",
    );
  verifySchema(plan, through.schema, latest);
  const entries = recordHistory(plan, prefix, 0);
  await connection.commit(plan.requests, `Baseline through ${through.id}`);
  return entries;
}

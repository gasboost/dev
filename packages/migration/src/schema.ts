import { createHash } from "node:crypto";
import type { TableDefinition } from "@gasboost/table";
import { z } from "zod";

export const HISTORY_SHEET = "__gasboost_migrations";
export const FORMAT_VERSION = 1;
export const migrationId = /^[0-9]{4}$/;

const name = z
  .string()
  .refine((value) => value.trim().length > 0, "Name must not be blank");
const tableSchema = z
  .strictObject({
    name: name.refine(
      (value) =>
        value.length <= 100 &&
        !/[:\\/?*\[\]]/.test(value) &&
        value.toLowerCase() !== HISTORY_SHEET,
      "Invalid or reserved sheet name",
    ),
    columns: z.array(name).min(1),
    primaryKey: name.optional(),
  })
  .superRefine(({ columns, primaryKey }, ctx) => {
    if (new Set(columns).size !== columns.length) {
      ctx.addIssue({
        code: "custom",
        path: ["columns"],
        message: "Duplicate columns",
      });
    }
    if (primaryKey !== undefined && !columns.includes(primaryKey)) {
      ctx.addIssue({
        code: "custom",
        path: ["primaryKey"],
        message: "Primary key must name a column",
      });
    }
  });

const physicalSchema = z.array(tableSchema).superRefine((tables, ctx) => {
  const names = tables.map((table) => table.name.toLowerCase());
  if (new Set(names).size !== names.length) {
    ctx.addIssue({ code: "custom", message: "Duplicate table names" });
  }
});

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const cell = scalar.nullable();
const record = z
  .custom<Record<string, CellValue>>((input) => {
    if (typeof input !== "object" || input === null) return false;
    const prototype = Object.getPrototypeOf(input);
    return (
      (prototype === Object.prototype || prototype === null) &&
      Object.values(input).every((value) => cell.safeParse(value).success)
    );
  }, "Expected a record of strings, finite numbers, booleans, or null")
  .transform((values) => ({ ...values }));

const operations = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("createTable"), table: tableSchema }),
  z.strictObject({ type: z.literal("addColumn"), table: name, column: name }),
  z.strictObject({
    type: z.literal("insert"),
    table: name,
    records: z.array(record).min(1),
  }),
  z.strictObject({
    type: z.literal("update"),
    table: name,
    key: scalar,
    changes: record,
  }),
]);

const migrationFile = z.strictObject({
  version: z.literal(FORMAT_VERSION),
  id: z.string().regex(migrationId),
  operations: z.array(operations).min(1),
  schema: physicalSchema,
});

export type CellValue = z.infer<typeof cell>;
export type MigrationTableDefinition = TableDefinition & {
  readonly readonly?: boolean | undefined;
};
export type PhysicalTable = Readonly<{
  name: string;
  columns: readonly string[];
  primaryKey?: string | undefined;
}>;
export type PhysicalSchema = readonly PhysicalTable[];
export type MigrationOperation =
  | { readonly type: "createTable"; readonly table: PhysicalTable }
  | {
      readonly type: "addColumn";
      readonly table: string;
      readonly column: string;
    }
  | {
      readonly type: "insert";
      readonly table: string;
      readonly records: readonly Readonly<Record<string, CellValue>>[];
    }
  | {
      readonly type: "update";
      readonly table: string;
      readonly key: Exclude<CellValue, null>;
      readonly changes: Readonly<Record<string, CellValue>>;
    };
export type Migration = Readonly<{
  version: typeof FORMAT_VERSION;
  id: string;
  operations: readonly MigrationOperation[];
  schema: PhysicalSchema;
}>;

function parse<T>(validator: z.ZodType<T>, input: unknown, context: string): T {
  const result = validator.safeParse(input);
  if (result.success) return result.data;
  const details = result.error.issues.map(
    (issue) => `${issue.path.join(".") || "root"}: ${issue.message}`,
  );
  throw new Error(`${context}: ${details.join("; ")}`);
}

export function extractSchema(
  tables: readonly MigrationTableDefinition[],
): PhysicalSchema {
  if (!Array.isArray(tables))
    throw new Error(
      'The named export "tables" must be an array of TableDefinition objects.',
    );

  const schema: PhysicalTable[] = [];
  for (const [index, table] of tables.entries()) {
    if (table?.readonly === true) continue;
    if (!(table?.schema instanceof z.ZodObject)) {
      throw new Error(`tables[${index}].schema must be a Zod object schema.`);
    }
    schema.push({
      name: table.name,
      columns: Object.keys(table.schema.shape),
      ...(table.primaryKey === undefined
        ? {}
        : { primaryKey: table.primaryKey }),
    });
  }
  return parse(physicalSchema, schema, "Invalid table definitions").sort(
    compareNames,
  );
}

function compareNames(a: PhysicalTable, b: PhysicalTable): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function diffSchema(
  before: PhysicalSchema,
  after: PhysicalSchema,
): MigrationOperation[] {
  const desired = new Map(after.map((table) => [table.name, table]));
  const existing = new Map(before.map((table) => [table.name, table]));
  for (const table of before) {
    if (!desired.has(table.name)) {
      throw new Error(
        `Removing or renaming table "${table.name}" is unsupported.`,
      );
    }
  }

  const changes: MigrationOperation[] = [];
  for (const table of after) {
    const previous = existing.get(table.name);
    if (!previous) {
      changes.push({ type: "createTable", table });
      continue;
    }
    if (table.primaryKey !== previous.primaryKey) {
      throw new Error(
        `Changing the primary key of "${table.name}" is unsupported.`,
      );
    }
    if (
      previous.columns.some((column, index) => table.columns[index] !== column)
    ) {
      throw new Error(
        `Columns in "${table.name}" must retain their order. Only appending columns is supported.`,
      );
    }
    for (const column of table.columns.slice(previous.columns.length)) {
      changes.push({ type: "addColumn", table: table.name, column });
    }
  }
  return changes;
}

export function nextId(previous?: string): string {
  const id = String(Number(previous ?? "0") + 1).padStart(4, "0");
  if (!migrationId.test(id)) throw new Error("Migration ID limit reached.");
  return id;
}

export function isKey(
  value: CellValue | undefined,
): value is Exclude<CellValue, null> {
  return value !== null && value !== undefined && value !== "";
}

function verifyRecord(
  table: PhysicalTable,
  values: Readonly<Record<string, CellValue>>,
) {
  for (const column of Object.keys(values)) {
    if (!table.columns.includes(column))
      throw new Error(`Unknown column "${column}" in "${table.name}".`);
  }
}

function schemaAfter(
  before: PhysicalSchema,
  operations: readonly MigrationOperation[],
): PhysicalSchema {
  const tables = new Map(before.map((table) => [table.name, table]));
  for (const operation of operations) {
    if (operation.type === "createTable") {
      const table = operation.table;
      if (
        [...tables.keys()].some(
          (name) => name.toLowerCase() === table.name.toLowerCase(),
        )
      ) {
        throw new Error(`Table "${table.name}" already exists.`);
      }
      tables.set(table.name, table);
      continue;
    }
    const table = tables.get(operation.table);
    if (!table) throw new Error(`Unknown table "${operation.table}".`);

    if (operation.type === "addColumn") {
      if (table.columns.includes(operation.column))
        throw new Error(
          `Column "${operation.column}" already exists in "${table.name}".`,
        );
      tables.set(table.name, {
        ...table,
        columns: [...table.columns, operation.column],
      });
    } else if (operation.type === "insert") {
      const keys = new Set<CellValue>();
      for (const values of operation.records) {
        verifyRecord(table, values);
        if (
          table.primaryKey === undefined &&
          !Object.values(values).some(isKey)
        ) {
          throw new Error(
            "Insert requires a nonblank value for a keyless record.",
          );
        }
        if (table.primaryKey !== undefined) {
          const key = Object.hasOwn(values, table.primaryKey)
            ? values[table.primaryKey]
            : undefined;
          if (!isKey(key))
            throw new Error(
              `Missing primary key in insert into "${table.name}".`,
            );
          if (keys.has(key))
            throw new Error(
              `Duplicate primary key in insert into "${table.name}".`,
            );
          keys.add(key);
        }
      }
    } else {
      verifyRecord(table, operation.changes);
      if (table.primaryKey === undefined)
        throw new Error(`Update requires a primary key in "${table.name}".`);
      if (!isKey(operation.key))
        throw new Error(`Update requires a nonblank key in "${table.name}".`);
      if (Object.keys(operation.changes).length === 0)
        throw new Error("Update requires at least one change.");
      if (Object.hasOwn(operation.changes, table.primaryKey))
        throw new Error("Changing a primary key is unsupported.");
    }
  }
  return [...tables.values()].sort(compareNames);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const properties = Object.entries(value).filter(
      ([, item]) => item !== undefined,
    );
    properties.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${properties.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function checksum(migration: Migration): string {
  return createHash("sha256").update(canonicalJson(migration)).digest("hex");
}

export function validateMigrations(input: readonly Migration[]): Migration[] {
  let before: PhysicalSchema = [];
  let previousId: string | undefined;
  return Array.from(input, (item) => {
    const expectedId = nextId(previousId);
    const migration = parse(
      migrationFile,
      item,
      `Invalid migration ${expectedId}`,
    );
    if (migration.id !== expectedId) {
      throw new Error(
        `Expected migration "${expectedId}", found "${migration.id}".`,
      );
    }
    try {
      const expected = schemaAfter(before, migration.operations);
      if (
        canonicalJson(expected) !==
        canonicalJson([...migration.schema].sort(compareNames))
      ) {
        throw new Error(
          "Operations do not produce the declared physical schema.",
        );
      }
    } catch (error) {
      throw new Error(
        `Invalid migration ${migration.id}: ${(error as Error).message}`,
      );
    }
    before = migration.schema;
    previousId = migration.id;
    return migration;
  });
}

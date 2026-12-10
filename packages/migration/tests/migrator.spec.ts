import type { sheets_v4 } from "@googleapis/sheets";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  apply,
  baseline,
  generate,
  loadMigrations,
  status,
  type Migration,
  type MigrationOperation,
  type PhysicalTable,
  type SheetsClient,
} from "../src/index.js";

type Cell = sheets_v4.Schema$CellData;
type Request = sheets_v4.Schema$Request;

interface Grid {
  properties: sheets_v4.Schema$SheetProperties;
  rows: Cell[][];
}

const id = "test-spreadsheet";
const history = "__gasboost_migrations";
const people = {
  name: "people",
  columns: ["id", "name", "formula"],
  primaryKey: "id",
} as const satisfies PhysicalTable;
const expanded = { ...people, columns: [...people.columns, "role"] };
const notes = { name: "team's notes", columns: ["text"] };
const initial: Migration = {
  id: "0001",
  version: 1,
  operations: [{ type: "createTable", table: people }],
  schema: [people],
};
const insert: MigrationOperation = {
  type: "insert",
  table: "people",
  records: [{ id: "001", name: "=literal" }],
};
const update: MigrationOperation = {
  type: "update",
  table: "people",
  key: "001",
  changes: { role: "admin" },
};
const second: Migration = {
  id: "0002",
  version: 1,
  schema: [expanded, notes],
  operations: [
    { type: "addColumn", table: "people", column: "role" },
    { type: "createTable", table: notes },
    insert,
    update,
    { type: "insert", table: notes.name, records: [{ text: "first" }] },
  ],
};
const third: Migration = {
  id: "0003",
  version: 1,
  schema: second.schema,
  operations: [
    { type: "insert", table: notes.name, records: [{ text: "second" }] },
  ],
};
const migrations = [initial, second, third];

const text = (stringValue: string): Cell => ({
  userEnteredValue: { stringValue },
});
const formula: Cell = {
  userEnteredValue: { formulaValue: "=1+1" },
  effectiveValue: { numberValue: 2 },
  userEnteredFormat: { numberFormat: { type: "NUMBER" } },
};

function grid(
  sheetId: number,
  title: string,
  rows: Cell[][],
  columnCount = rows[0]?.length ?? 1,
): Grid {
  return {
    properties: {
      sheetId,
      title,
      sheetType: "GRID",
      gridProperties: { rowCount: Math.max(1, rows.length), columnCount },
    },
    rows,
  };
}

function sheets(...grids: Grid[]) {
  const requests: Request[][] = [];
  let beforeCommit: ((call: number) => void) | undefined;
  let afterCommit: ((call: number) => void) | undefined;
  const get = vi.fn<SheetsClient["spreadsheets"]["get"]>(async (params) => {
    expect(params.spreadsheetId).toBe(id);
    return {
      data: {
        sheets: structuredClone(
          grids.map(({ properties }) => ({ properties })),
        ),
      },
    };
  });
  const getByDataFilter = vi.fn<
    SheetsClient["spreadsheets"]["getByDataFilter"]
  >(async (params) => {
    expect(params.spreadsheetId).toBe(id);
    expect(params.fields).toBe(
      "sheets(properties(sheetId),data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue))))",
    );
    const ids = params.requestBody?.dataFilters?.map(
      (filter) => filter.gridRange?.sheetId,
    );
    return {
      data: {
        sheets: structuredClone(
          grids
            .filter(({ properties }) => ids?.includes(properties.sheetId))
            .map(({ properties, rows }) => ({
              properties,
              data: [{ rowData: rows.map((values) => ({ values })) }],
            })),
        ),
      },
    };
  });
  const batchUpdate = vi.fn<SheetsClient["spreadsheets"]["batchUpdate"]>(
    async (params, options) => {
      expect(params.spreadsheetId).toBe(id);
      expect(options).toEqual({ retry: false, retryConfig: { retry: 0 } });
      const batch = params.requestBody!.requests!;
      requests.push(batch);
      beforeCommit?.(requests.length);
      const planned = structuredClone(grids);
      for (const request of batch) {
        if (request.addSheet) {
          const { properties } = request.addSheet;
          expect(
            planned.some(
              (sheet) => sheet.properties.sheetId === properties!.sheetId,
            ),
          ).toBe(false);
          planned.push({
            properties: { ...properties, sheetType: "GRID" },
            rows: [],
          });
        } else if (request.appendDimension) {
          const { sheetId, dimension, length } = request.appendDimension;
          const sheet = planned.find(
            (item) => item.properties.sheetId === sheetId,
          )!;
          const field = dimension === "ROWS" ? "rowCount" : "columnCount";
          sheet.properties.gridProperties![field] =
            sheet.properties.gridProperties![field]! + length!;
        } else {
          const { start, fields, rows } = request.updateCells!;
          expect(fields).toBe("userEnteredValue");
          const sheet = planned.find(
            (item) => item.properties.sheetId === start!.sheetId,
          )!;
          rows!.forEach(({ values }, index) => {
            const rowIndex = start!.rowIndex! + index;
            expect(rowIndex).toBeLessThan(
              sheet.properties.gridProperties!.rowCount!,
            );
            const row = (sheet.rows[rowIndex] ??= []);
            values!.forEach((value, offset) => {
              const columnIndex = start!.columnIndex! + offset;
              expect(columnIndex).toBeLessThan(
                sheet.properties.gridProperties!.columnCount!,
              );
              const destination = { ...row[columnIndex] };
              delete destination.effectiveValue;
              delete destination.userEnteredValue;
              row[columnIndex] = { ...destination, ...value };
            });
          });
        }
      }
      grids.splice(0, grids.length, ...planned);
      afterCommit?.(requests.length);
    },
  );
  return {
    requests,
    batchUpdate,
    target: {
      spreadsheetId: id,
      migrations,
      client: { spreadsheets: { get, getByDataFilter, batchUpdate } },
    },
    failBeforeCommit: (fn: typeof beforeCommit) => {
      beforeCommit = fn;
    },
    failAfterCommit: (fn: typeof afterCommit) => {
      afterCommit = fn;
    },
    named: (name: string) =>
      grids.find((item) => item.properties.title === name),
  };
}

describe("Sheets migrations", () => {
  it("generates and applies migrations only for writable tables", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gasboost-migrations-"));
    try {
      const employees = {
        name: "employees",
        schema: z.object({ id: z.string() }),
        primaryKey: "id",
        readonly: true,
      };
      const teams = {
        name: "teams",
        schema: z.object({ id: z.string() }),
        primaryKey: "id",
        readonly: false,
      };
      const offices = { name: "offices", schema: z.object({ name: z.string() }) };
      await expect(
        generate({ tables: [employees], directory }),
      ).resolves.toBeNull();
      await generate({ tables: [employees, teams, offices], directory });
      await generate({
        tables: [
          {
            ...employees,
            schema: employees.schema.extend({ role: z.string() }),
          },
          { ...teams, schema: teams.schema.extend({ label: z.string() }) },
          offices,
        ],
        directory,
      });

      const migrations = await loadMigrations(directory);
      const officesSchema = { name: "offices", columns: ["name"] };
      const teamsSchema = { name: "teams", columns: ["id"], primaryKey: "id" };
      expect(migrations).toEqual([
        {
          version: 1,
          id: "0001",
          schema: [officesSchema, teamsSchema],
          operations: [
            { type: "createTable", table: officesSchema },
            { type: "createTable", table: teamsSchema },
          ],
        },
        {
          version: 1,
          id: "0002",
          schema: [officesSchema, { ...teamsSchema, columns: ["id", "label"] }],
          operations: [{ type: "addColumn", table: "teams", column: "label" }],
        },
      ]);

      const readonlySheet = grid(1, "employees", [[text("id")], [text("001")]]);
      const db = sheets(readonlySheet);
      await expect(apply({ ...db.target, migrations })).resolves.toMatchObject([
        { id: "0001" },
        { id: "0002" },
      ]);
      expect(db.named("employees")).toEqual(readonlySheet);
      expect(db.named("offices")?.rows).toEqual([[text("name")]]);
      expect(db.named("teams")?.rows).toEqual([[text("id"), text("label")]]);
      for (const request of db.requests.flat()) {
        expect(request.addSheet?.properties?.title).not.toBe("employees");
        expect(request.appendDimension?.sheetId).not.toBe(1);
        expect(request.updateCells?.start?.sheetId).not.toBe(1);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("applies DDL, DML and history together, keeps unrelated sheets, and reruns without writing", async () => {
    const unrelated = grid(1, "Sheet1", [[formula]]);
    const db = sheets(unrelated);
    const target = { ...db.target, migrations: [initial, second] };
    await expect(status(target)).resolves.toMatchObject({
      applied: [],
      pending: ["0001", "0002"],
    });
    expect(db.batchUpdate).not.toHaveBeenCalled();
    await expect(apply(target)).resolves.toMatchObject([
      { id: "0001" },
      { id: "0002" },
    ]);
    expect(db.requests).toHaveLength(2);
    expect(db.named("Sheet1")).toEqual(unrelated);
    expect(db.named("people")?.rows).toEqual([
      expanded.columns.map(text),
      [text("001"), text("=literal"), {}, text("admin")],
    ]);
    expect(db.named(notes.name)?.rows).toEqual([
      [text("text")],
      [text("first")],
    ]);
    expect(db.named(history)?.rows[0]).toEqual(
      ["id", "checksum", "appliedAt"].map(text),
    );
    for (const [index, batch] of db.requests.entries()) {
      expect(batch.at(-1)?.updateCells?.start?.sheetId).toEqual(
        db.named(history)?.properties.sheetId,
      );
      expect(batch.at(-1)?.updateCells?.rows?.[0]?.values?.[0]).toEqual(
        text(target.migrations[index]!.id),
      );
    }
    await expect(status(target)).resolves.toMatchObject({
      applied: [{ id: "0001" }, { id: "0002" }],
      pending: [],
    });
    await expect(apply(target)).resolves.toEqual([]);
    expect(db.requests).toHaveLength(2);
  });

  it("references a table and a column created earlier in the same migration", async () => {
    const db = sheets();
    const combined: Migration = {
      ...initial,
      schema: [expanded],
      operations: [
        ...initial.operations,
        { type: "addColumn", table: "people", column: "role" },
        insert,
        update,
      ],
    };
    await apply({ ...db.target, migrations: [combined] });
    expect(db.requests).toHaveLength(1);
    expect(db.named("people")?.rows[1]?.[3]).toEqual(text("admin"));
  });

  it("baselines an existing DB and applies only the next migration, preserving data, formulas and formatting", async () => {
    const existing = grid(
      7,
      "people",
      [
        people.columns.map(text),
        [
          text("old"),
          text("Original"),
          formula,
          { userEnteredFormat: { textFormat: { bold: true } } },
        ],
      ],
      4,
    );
    const db = sheets(existing);
    await expect(apply(db.target)).rejects.toThrow(/already exists/);
    await expect(status(db.target)).resolves.toMatchObject({
      state: "inconsistent",
    });
    expect(db.batchUpdate).not.toHaveBeenCalled();
    await expect(
      baseline({ ...db.target, through: "0001" }),
    ).resolves.toMatchObject([{ id: "0001" }]);
    expect(db.named("people")).toEqual(existing);
    expect(db.requests).toHaveLength(1);
    expect(
      db.requests[0]?.some(
        (request) => request.updateCells?.start?.sheetId === 7,
      ),
    ).toBe(false);
    await expect(baseline({ ...db.target, through: "0001" })).rejects.toThrow(
      /existing migration history/,
    );
    await expect(apply(db.target)).resolves.toMatchObject([
      { id: "0002" },
      { id: "0003" },
    ]);
    expect(db.named("people")?.rows[1]).toEqual(existing.rows[1]);
  });

  it("checks existing schema and explicitly confirms DML when baselining", async () => {
    const db = sheets(
      grid(9, "people", [expanded.columns.map(text)]),
      grid(8, notes.name, [notes.columns.map(text)]),
    );
    await expect(baseline({ ...db.target, through: "9999" })).rejects.toThrow(
      /existing migration ID/,
    );
    await expect(baseline({ ...db.target, through: "0001" })).rejects.toThrow(
      /Header or sheet type mismatch/,
    );
    await expect(baseline({ ...db.target, through: "0002" })).rejects.toThrow(
      /Confirm/,
    );
    expect(db.batchUpdate).not.toHaveBeenCalled();
    await expect(
      baseline({ ...db.target, through: "0002", confirmDml: true }),
    ).resolves.toMatchObject([{ id: "0001" }, { id: "0002" }]);
    expect(db.requests).toHaveLength(1);
    await expect(status(db.target)).resolves.toMatchObject({
      pending: ["0003"],
    });
  });

  it.each([
    text("occupied"),
    formula,
    { effectiveValue: { stringValue: "spilled" } },
  ])(
    "refuses a column destination containing data or formulas",
    async (cell) => {
      const db = sheets(
        grid(9, "people", [
          people.columns.map(text),
          [text("old"), {}, {}, cell],
        ]),
      );
      await baseline({ ...db.target, through: "0001" });
      await expect(apply(db.target)).rejects.toThrow(/destination contains/);
      expect(db.requests).toHaveLength(1);
    },
  );

  it("updates only explicit cells, supports null as a clear, and leaves formulas intact", async () => {
    const db = sheets(
      grid(9, "people", [
        people.columns.map(text),
        [text("001"), text("Before"), formula],
      ]),
    );
    const change: Migration = {
      ...initial,
      id: "0002",
      operations: [
        {
          type: "update",
          table: "people",
          key: "001",
          changes: { name: null },
        },
      ],
    };
    const target = { ...db.target, migrations: [initial, change] };
    await baseline({ ...target, through: "0001" });
    await apply(target);
    expect(db.named("people")?.rows[1]).toEqual([text("001"), {}, formula]);
  });

  it.each([
    [
      "duplicate insert input",
      { ...insert, records: [{ id: "001" }, { id: "001" }] },
      /Duplicate primary key in insert/,
    ],
    ["existing key", insert, /would duplicate/],
    [
      "missing inserted key",
      { ...insert, records: [{ name: "no key" }] },
      /Missing primary key/,
    ],
    [
      "missing update target",
      { ...update, key: "missing", changes: { name: true } },
      /did not find/,
    ],
    [
      "unknown insert column",
      { ...insert, records: [{ id: "1", unknown: 1 }] },
      /Unknown column/,
    ],
    [
      "unknown update column",
      { ...update, changes: { unknown: 1 } },
      /Unknown column/,
    ],
    [
      "primary key change",
      { ...update, changes: { id: "new" } },
      /Changing a primary key/,
    ],
    [
      "nonfinite value",
      { ...update, changes: { name: Infinity } },
      /finite numbers/,
    ],
    [
      "object value",
      { ...update, changes: { name: new Date() } },
      /finite numbers/,
    ],
  ] as const)("rejects %s without a write", async (_, invalid, reason) => {
    const db = sheets(
      grid(9, "people", [people.columns.map(text), [text("001")]]),
    );
    const change: Migration = {
      ...initial,
      id: "0002",
      operations: [invalid as MigrationOperation],
    };
    await baseline({ ...db.target, migrations: [initial], through: "0001" });
    await expect(
      apply({ ...db.target, migrations: [initial, change] }),
    ).rejects.toThrow(reason);
    expect(db.requests).toHaveLength(1);
  });

  it("rejects duplicate keys already present in the database", async () => {
    const db = sheets(
      grid(9, "people", [
        people.columns.map(text),
        [text("001")],
        [text("001")],
      ]),
    );
    const change: Migration = {
      ...initial,
      id: "0002",
      operations: [
        { ...update, changes: { name: "new" } } as MigrationOperation,
      ],
    };
    await baseline({ ...db.target, migrations: [initial], through: "0001" });
    await expect(
      apply({ ...db.target, migrations: [initial, change] }),
    ).rejects.toThrow(/Duplicate primary key/);
    expect(db.requests).toHaveLength(1);
  });

  it("stops after a rejected batch without writing its history or touching later migrations", async () => {
    const db = sheets();
    db.failBeforeCommit((call) => {
      if (call === 2) throw { response: { status: 400 } };
    });
    await expect(apply(db.target)).rejects.toThrow(/0002 was rejected/);
    expect(db.requests).toHaveLength(2);
    expect(db.named(notes.name)).toBeUndefined();
    await expect(status(db.target)).resolves.toMatchObject({
      applied: [{ id: "0001" }],
      pending: ["0002", "0003"],
    });
  });

  it("never resends after losing a response and recovers committed keyless inserts from history", async () => {
    const db = sheets();
    db.failAfterCommit((call) => {
      if (call === 2) throw new Error("socket closed");
    });
    await expect(apply(db.target)).rejects.toThrow(/unknown outcome/);
    expect(db.requests).toHaveLength(2);
    await expect(apply(db.target)).resolves.toMatchObject([{ id: "0003" }]);
    expect(db.requests).toHaveLength(3);
    expect(db.named(notes.name)?.rows).toEqual([
      [text("text")],
      [text("first")],
      [text("second")],
    ]);
  });

  it("can resume once an unknown-outcome request has ended without committing", async () => {
    const db = sheets();
    db.failBeforeCommit((call) => {
      if (call === 1) throw new Error("timeout");
    });
    await expect(apply(db.target)).rejects.toThrow(/unknown outcome/);
    expect(db.requests).toHaveLength(1);
    await expect(apply(db.target)).resolves.toMatchObject([
      { id: "0001" },
      { id: "0002" },
      { id: "0003" },
    ]);
  });

  it.each([
    [
      "checksum",
      (rows: Cell[][]) => {
        rows[1]![1] = text("changed");
      },
      /checksum mismatch/,
    ],
    [
      "unknown id",
      (rows: Cell[][]) => {
        rows[1]![0] = text("9999");
      },
      /local order/,
    ],
    [
      "missing row",
      (rows: Cell[][]) => {
        rows[1] = [];
      },
      /local order/,
    ],
    [
      "duplicate id",
      (rows: Cell[][]) => {
        rows[2] = rows[1]!;
      },
      /local order/,
    ],
    [
      "wrong order",
      (rows: Cell[][]) => {
        [rows[1], rows[2]] = [rows[2]!, rows[1]!];
      },
      /local order/,
    ],
    [
      "history header",
      (rows: Cell[][]) => {
        rows[0]![2] = text("time");
      },
      /Header or sheet type mismatch/,
    ],
    [
      "history date",
      (rows: Cell[][]) => {
        rows[1]![2] = text("2026-02-30T01:02:03Z");
      },
      /Invalid history row/,
    ],
  ] as const)("reports and rejects corrupt %s", async (_, corrupt, reason) => {
    const db = sheets();
    await apply(db.target);
    corrupt(db.named(history)!.rows);
    const result = await status(db.target);
    expect(result.state).toBe("inconsistent");
    if (result.state === "inconsistent") expect(result.reason).toMatch(reason);
    await expect(apply(db.target)).rejects.toThrow(reason);
    expect(db.requests).toHaveLength(3);
  });

  it("detects changed and deleted applied files, and managed schema drift", async () => {
    const db = sheets();
    await apply(db.target);
    const edited = {
      ...second,
      operations: second.operations.map((op) =>
        op.type === "update" ? { ...op, changes: { role: "different" } } : op,
      ),
    };
    await expect(
      apply({ ...db.target, migrations: [initial, edited, third] }),
    ).rejects.toThrow(/checksum mismatch/);
    await expect(
      apply({ ...db.target, migrations: [initial, second] }),
    ).rejects.toThrow(/Expected no entry/);
    db.named("people")!.rows[0]![0] = text("wrong-id");
    await expect(status(db.target)).resolves.toMatchObject({
      state: "inconsistent",
    });
    await expect(apply(db.target)).rejects.toThrow(
      /Header or sheet type mismatch/,
    );
    expect(db.requests).toHaveLength(3);
  });

  it("rejects oversize migrations without splitting or writing them", async () => {
    const db = sheets();
    const big = {
      ...initial,
      operations: [
        ...initial.operations,
        {
          type: "insert",
          table: "people",
          records: [{ id: "key", name: "x".repeat(2_000_000) }],
        },
      ],
    } satisfies Migration;
    await expect(apply({ ...db.target, migrations: [big] })).rejects.toThrow(
      /Split the unapplied work/,
    );
    expect(db.batchUpdate).not.toHaveBeenCalled();
  });
});

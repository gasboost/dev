import { defineTable } from "@gasboost/table";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { generate, loadMigrations, type Migration } from "../src/index.js";

const people = defineTable({
  name: "people",
  schema: z.object({ id: z.string(), name: z.string() }),
  primaryKey: "id",
});
const offices = defineTable({
  name: "offices",
  schema: z.object({ name: z.string() }),
});
const withOffice = {
  ...people,
  schema: people.schema.extend({ office: z.string() }),
};

describe("generation and files", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "gasboost-migrations-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("generates from definitions and extends the last local snapshot without a database", async () => {
    const initial = await generate({ tables: [people], directory });
    expect(initial?.migration).toEqual({
      version: 1,
      id: "0001",
      operations: [
        {
          type: "createTable",
          table: { name: "people", columns: ["id", "name"], primaryKey: "id" },
        },
      ],
      schema: [{ name: "people", columns: ["id", "name"], primaryKey: "id" }],
    });
    const next = await generate({ tables: [withOffice, offices], directory });
    expect(next?.migration.operations).toEqual([
      { type: "createTable", table: { name: "offices", columns: ["name"] } },
      { type: "addColumn", table: "people", column: "office" },
    ]);
    await expect(
      generate({ tables: [offices, withOffice], directory }),
    ).resolves.toBeNull();
    await expect(
      generate({
        tables: [
          offices,
          {
            ...withOffice,
            schema: withOffice.schema.extend({ office: z.number() }),
          },
        ],
        directory,
      }),
    ).resolves.toBeNull();
    await expect(loadMigrations(directory)).resolves.toEqual([
      initial?.migration,
      next?.migration,
    ]);
    expect(await readdir(directory)).toEqual(["0001.ts", "0002.ts"]);
  });

  it.each([
    ["table deletion", [], /Removing or renaming/],
    [
      "column deletion",
      [{ ...people, schema: z.object({ id: z.string() }) }],
      /retain their order/,
    ],
    [
      "column reorder",
      [{ ...people, schema: z.object({ name: z.string(), id: z.string() }) }],
      /retain their order/,
    ],
    [
      "column insertion",
      [
        {
          ...people,
          schema: z.object({
            id: z.string(),
            office: z.string(),
            name: z.string(),
          }),
        },
      ],
      /retain their order/,
    ],
    [
      "key change",
      [{ ...people, primaryKey: "name" }],
      /Changing the primary key/,
    ],
    [
      "invalid key",
      [{ ...people, primaryKey: "unknown" }],
      /Primary key must name a column/,
    ],
    ["duplicates", [people, people], /Duplicate table names/],
    [
      "reserved name",
      [{ ...people, name: "__Gasboost_Migrations" }],
      /reserved sheet name/,
    ],
    [
      "empty columns",
      [{ ...offices, schema: z.object({}) }],
      /Invalid table definitions/,
    ],
    [
      "blank column",
      [{ ...offices, schema: z.object({ " ": z.string() }) }],
      /Name must not be blank/,
    ],
  ] as const)(
    "rejects %s without advancing the snapshot",
    async (_, tables, reason) => {
      await generate({ tables: [people], directory });
      const path = join(directory, "0001.ts");
      const original = await readFile(path, "utf8");
      await expect(generate({ tables, directory })).rejects.toThrow(reason);
      expect(await readdir(directory)).toEqual(["0001.ts"]);
      expect(await readFile(path, "utf8")).toBe(original);
    },
  );

  it("validates historical snapshots and file order before generating", async () => {
    const { migration, path } = (await generate({
      tables: [people],
      directory,
    }))!;
    const invalid: Migration = { ...migration, schema: [] };
    await writeFile(path, `export default ${JSON.stringify(invalid)};\n`);
    await expect(generate({ tables: [withOffice], directory })).rejects.toThrow(
      /do not produce/,
    );
    await rm(path);
    await writeFile(
      join(directory, "0002.ts"),
      `export default ${JSON.stringify({ ...migration, id: "0002" })};\n`,
    );
    await expect(loadMigrations(directory)).rejects.toThrow(
      /Expected migration "0001"/,
    );
  });

  it("keeps existing migration files when a managed table becomes readonly", async () => {
    const { migration, path } = (await generate({
      tables: [people, offices],
      directory,
    }))!;
    const original = await readFile(path, "utf8");

    await expect(
      generate({ tables: [people, { ...offices, readonly: true }], directory }),
    ).rejects.toThrow('Removing or renaming table "offices" is unsupported.');

    expect(await readdir(directory)).toEqual(["0001.ts"]);
    expect(await readFile(path, "utf8")).toBe(original);
    await expect(loadMigrations(directory)).resolves.toEqual([migration]);
  });

  it("loads declarative files without executing code", async () => {
    const { path } = (await generate({ tables: [people], directory }))!;
    await writeFile(
      path,
      'throw new Error("this file ran");\nexport default {};\n',
    );
    await expect(loadMigrations(directory)).rejects.toThrow(
      /Expected a default export/,
    );
  });

  it("allows a separate DML file and uses its schema as the next generation baseline", async () => {
    const { migration } = (await generate({ tables: [people], directory }))!;
    const seed = {
      ...migration,
      id: "0002",
      operations: [
        {
          type: "insert",
          table: "people",
          records: [{ id: "001", name: "Ken" }],
        },
      ],
    } satisfies Migration;
    await writeFile(
      join(directory, "0002.ts"),
      `export default ${JSON.stringify(seed)};\n`,
    );
    await expect(
      generate({ tables: [withOffice], directory }),
    ).resolves.toMatchObject({
      migration: { id: "0003", operations: [{ type: "addColumn" }] },
    });
  });
});

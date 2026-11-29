import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("gasboost migrate CLI", () => {
  let root: string;
  let credentialsPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(process.cwd(), ".gasboost-cli-e2e-"));
    credentialsPath = join(root, "missing-adc.json");
    await mkdir(join(root, "src"));
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { paths: { "@/*": ["./src/*"] } },
      }),
    );
    await writeFile(
      join(root, "src", "fields.ts"),
      'export { z } from "zod";\n',
    );
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function run(...args: string[]) {
    return new Promise<{
      code: number | string;
      stdout: string;
      stderr: string;
    }>((resolve) => {
      execFile(
        process.execPath,
        [join(process.cwd(), "dist", "bin.js"), "migrate", ...args],
        {
          cwd: root,
          env: {
            ...process.env,
            GOOGLE_APPLICATION_CREDENTIALS: credentialsPath,
          },
        },
        (error, stdout, stderr) =>
          resolve({ code: error?.code ?? 0, stdout, stderr }),
      );
    });
  }

  function config(value: object) {
    return writeFile(
      join(root, "gasboost.config.ts"),
      `import { defineGasboostConfig } from "@gasboost/cli";\nexport default defineGasboostConfig(${JSON.stringify(value)});\n`,
    );
  }

  function source(content: string) {
    return writeFile(join(root, "src", "tables.ts"), content);
  }

  const settings = {
    migration: { source: "src/tables.ts", out: "migrations" },
  };
  const definition = `
import { defineTable } from "@gasboost/table";
import { z } from "@/fields";
export const employees = defineTable({
  name: "employees",
  schema: z.object({ id: z.string(), name: z.string() }),
  primaryKey: "id",
});
`;

  it("loads the production table definitions through ModuleLoader and generates again after only those definitions change", async () => {
    await config(settings);
    await source(definition + "export const tables = [employees] as const;");
    expect(await run("generate")).toMatchObject({
      code: 0,
      stderr: "",
      stdout: expect.stringContaining("0001.ts"),
    });
    const directory = join(root, "migrations");
    const first = await readFile(join(directory, "0001.ts"), "utf8");
    expect(first).toContain('"type": "createTable"');
    expect(first).toContain('"name": "employees"');
    expect(first).toContain('"primaryKey": "id"');

    await source(
      definition.replace(
        "name: z.string()",
        "name: z.string(), office: z.string()",
      ) +
        `
const offices = defineTable({ name: "offices", schema: z.object({ name: z.string() }) });
export const tables = [employees, offices] as const;
`,
    );
    expect(await run("generate")).toMatchObject({
      code: 0,
      stderr: "",
      stdout: expect.stringContaining("0002.ts"),
    });
    const second = await readFile(join(directory, "0002.ts"), "utf8");
    expect(second).toContain(
      '"type": "addColumn",\n      "table": "employees",\n      "column": "office"',
    );
    expect(second).toContain(
      '"type": "createTable",\n      "table": {\n        "name": "offices"',
    );
    expect(await readFile(join(directory, "0001.ts"), "utf8")).toBe(first);
    expect(await run("generate")).toMatchObject({
      code: 0,
      stdout: "No schema changes.\n",
    });
    expect(await readdir(directory)).toEqual(["0001.ts", "0002.ts"]);
  });

  it("reports absent or invalid config, missing sources, load errors and invalid named exports", async () => {
    await config({});
    expect(await run("generate")).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Configure migration.source"),
    });
    await config({ migration: { out: "migrations" } });
    expect(await run("generate")).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("requires nonblank source and out"),
    });
    await config(settings);
    expect(await run("generate")).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("source could not be found"),
    });
    await source('throw new Error("sensitive error");\n');
    const loadError = await run("generate");
    expect(loadError).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("source could not be loaded"),
    });
    expect(loadError.stderr).not.toContain("sensitive error");
    await source("export default [];");
    expect(await run("generate")).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('named "tables" array'),
    });
    await source('export const tables = [{ name: "employees", schema: {} }];');
    expect(await run("generate")).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Zod object schema"),
    });
  });

  it("requires an explicit spreadsheet ID and baseline ID and reports ADC errors without disclosing credentials", async () => {
    await config(settings);
    for (const action of ["apply", "status", "baseline"]) {
      expect(await run(action)).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("--spreadsheet-id"),
      });
    }
    expect(await run("baseline", "--spreadsheet-id", "target")).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("--through"),
    });
    expect(
      await run("status", "--spreadsheet-id", "https://example.org/"),
    ).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("valid Google Spreadsheet ID"),
    });
    const result = await run("status", "--spreadsheet-id", "target");
    expect(result).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Application Default Credentials"),
    });
    expect(result.stderr).not.toContain(credentialsPath);
  });
});

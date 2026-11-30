import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadGasboostConfig, ModuleLoader } from "@gasboost/config";
import {
  apply,
  baseline,
  generate,
  loadMigrations,
  status,
} from "@gasboost/migration";
import type { TableDefinition } from "@gasboost/table";

export const migrateUsage = [
  "  gasboost migrate generate",
  "  gasboost migrate apply --spreadsheet-id <id>",
  "  gasboost migrate status --spreadsheet-id <id>",
  "  gasboost migrate baseline --spreadsheet-id <id> --through <migration-id> [--confirm-dml]",
];

export class MigrateCommand {
  constructor(
    private readonly projectRoot: string,
    private readonly moduleLoader: ModuleLoader,
  ) {}

  async execute([action, ...args]: readonly string[]): Promise<void> {
    if (action === "--help" || action === "-h") {
      console.log(["Usage:", ...migrateUsage].join("\n"));
      return;
    }
    if (
      action !== "generate" &&
      action !== "apply" &&
      action !== "status" &&
      action !== "baseline"
    ) {
      throw new Error(
        ["Choose a migration command:", ...migrateUsage].join("\n"),
      );
    }

    const { values, tokens } = parseArgs({
      args,
      options: {
        ...(action !== "generate" && { "spreadsheet-id": { type: "string" } }),
        ...(action === "baseline" && {
          through: { type: "string" },
          "confirm-dml": { type: "boolean" },
        }),
      } as const,
      tokens: true,
    });
    if (
      new Set(
        tokens.map((token) =>
          token.kind === "option" ? token.name : token.kind,
        ),
      ).size !== tokens.length
    ) {
      throw new Error("Migration options must be specified only once.");
    }
    const spreadsheetId =
      typeof values["spreadsheet-id"] === "string"
        ? values["spreadsheet-id"]
        : "";
    const through = typeof values.through === "string" ? values.through : "";
    if (action !== "generate" && !spreadsheetId.trim()) {
      throw new Error("Specify the target with --spreadsheet-id.");
    }
    if (action === "baseline" && !through.trim()) {
      throw new Error("Specify the baseline migration with --through.");
    }

    const { migration } = await loadGasboostConfig({
      projectRoot: this.projectRoot,
    });
    if (!migration)
      throw new Error(
        "Configure migration.source and migration.out in gasboost.config.ts.",
      );
    const directory = resolve(this.projectRoot, migration.out);

    if (action === "generate") {
      const source = resolve(this.projectRoot, migration.source);
      try {
        await access(source);
      } catch {
        throw new Error(
          `Migration source could not be found or read: ${source}`,
        );
      }
      let module: { readonly tables?: readonly TableDefinition[] };
      try {
        module = await this.moduleLoader.import(migration.source);
      } catch {
        throw new Error(
          `Migration source could not be loaded: ${source}. Check TypeScript imports and use a shared module that runs in Node.js.`,
        );
      }
      if (!Array.isArray(module.tables)) {
        throw new Error(
          `Migration source must export a named "tables" array: ${source}`,
        );
      }
      const result = await generate({ tables: module.tables, directory });
      console.log(
        result ? `Migration generated: ${result.path}` : "No schema changes.",
      );
      return;
    }

    const target = {
      spreadsheetId,
      migrations: await loadMigrations(directory),
    };
    if (action === "status") {
      const result = await status(target);
      if (result.state === "inconsistent")
        throw new Error(`Migration inconsistency: ${result.reason}`);
      console.log(
        `Applied: ${result.applied.map(({ id }) => id).join(", ") || "none"}`,
      );
      console.log(`Pending: ${result.pending.join(", ") || "none"}`);
    } else if (action === "baseline") {
      const entries = await baseline({
        ...target,
        through,
        confirmDml: values["confirm-dml"] === true,
      });
      console.log(`Baseline recorded through ${entries.at(-1)!.id}.`);
    } else {
      const entries = await apply(target);
      console.log(
        entries.length
          ? `Applied: ${entries.map(({ id }) => id).join(", ")}`
          : "No pending migrations.",
      );
    }
  }
}

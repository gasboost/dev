import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GeneratedFile } from "./generator.js";

const biome = createRequire(import.meta.url).resolve(
  "@biomejs/biome/bin/biome",
);

export function prepareFiles(cwd: string, paths: string[]): void {
  execFileSync(process.execPath, [biome, "check", "--write", ...paths], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// Process the complete project in one invocation with its own Biome config.
export function formatTemplates(files: GeneratedFile[]): GeneratedFile[] {
  const root = mkdtempSync(join(tmpdir(), "gasboost-templates-"));
  try {
    for (const { path, content } of files) {
      const destination = join(root, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, content);
    }
    prepareFiles(root, ["."]);
    return files.map(({ path }) => ({
      path,
      content: readFileSync(join(root, path), "utf8"),
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { prepareFiles } from "./biome.js";
import { spawn } from "node:child_process";
import {
  normalizeCapabilities,
  type CapabilitySelection,
} from "./capabilities.js";

export function frontendRegistryItem(
  selection: CapabilitySelection,
): string | undefined {
  const capabilities = normalizeCapabilities(selection);
  return !capabilities.frontend
    ? undefined
    : capabilities.realtime
      ? "gasboost/ui/frontend-auth-realtime"
      : capabilities.authentication
        ? "gasboost/ui/frontend-auth"
        : "gasboost/ui/frontend";
}

export async function installFrontend({
  targetDirectory,
  capabilities,
}: {
  targetDirectory: string;
  capabilities: CapabilitySelection;
}): Promise<void> {
  const item = frontendRegistryItem(capabilities);
  if (!item) return;
  const sourceRoot = join(targetDirectory, "src");
  const existing = new Set(await sourceFiles(sourceRoot));
  await new Promise<void>((resolve, reject) => {
    const command = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const child = spawn(
      command,
      ["dlx", "shadcn@latest", "add", item, "--yes"],
      {
        cwd: targetDirectory,
        detached: process.platform !== "win32",
        stdio: "inherit",
        shell: process.platform === "win32",
      },
    );
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32" && child.pid !== undefined)
          process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }, 180_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `Frontend installation failed (${String(code)}). Retry in ${targetDirectory}: pnpm dlx shadcn@latest add ${item} --yes`,
          ),
        );
    });
  });
  const added = (await sourceFiles(sourceRoot)).filter(
    (path) => !existing.has(path),
  );
  for (const path of added) {
    const file = join(sourceRoot, path);
    const source = await readFile(file, "utf8");
    const updated = normalizeRegistrySource(path, source);
    if (updated !== source) await writeFile(file, updated);
  }
  prepareFiles(targetDirectory, [
    "package.json",
    "components.json",
    ...added.map((path) => join("src", path)),
  ]);
}

async function sourceFiles(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, {
      recursive: true,
      withFileTypes: true,
    });
    return entries
      .filter((entry) => entry.isFile() && /\.(tsx?|css)$/.test(entry.name))
      .map((entry) => relative(root, join(entry.parentPath, entry.name)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

// Adapt the registry's two React entry points and realtime shell until upstream
// ships these changes. Only newly installed files are eligible.
function normalizeRegistrySource(path: string, source: string): string {
  if (path === join("frontend", "main.tsx")) {
    const guard = 'if (!container) throw new Error("Missing #root element");';
    return source
      .replace(
        'createRoot(document.getElementById("root")!)',
        `const container = document.getElementById("root");\n${guard}\ncreateRoot(container)`,
      )
      .replace(
        "const root = createRoot(container!);",
        `${guard}\nconst root = createRoot(container);`,
      );
  }
  if (path === join("frontend", "hooks", "useRtdb.ts")) {
    return source.replace(
      /subscriptions\.forEach\(\(?unsubscribe\)? => unsubscribe\(\)\);/,
      "for (const unsubscribe of subscriptions) unsubscribe();",
    );
  }
  if (path === join("frontend", "App.tsx")) {
    // Token changes must still trigger sync, including sign-out.
    return source.replace(
      '"Firebase authentication synchronization failed", error',
      '"Firebase authentication synchronization failed", token ? "signed in" : "signed out", error',
    );
  }
  return source;
}

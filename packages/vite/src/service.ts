import { createHash, createHmac } from "node:crypto";
import { parseEnv } from "node:util";
import { existsSync, statSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  loadGasboostConfig,
  type GasboostServiceConfig,
} from "@gasboost/config";
import {
  transformWithOxc,
  type Rolldown,
  type Plugin,
  type ResolvedConfig,
} from "vite";

export interface ServiceCredentials {
  readonly id: string;
  readonly tokens: Readonly<Record<string, string | undefined>>;
  readonly trustedClients: readonly {
    readonly id: string;
    readonly tokenHash: string;
  }[];
}

export function deriveCredentials(
  service: GasboostServiceConfig,
  secret: string,
  onToken?: (token: string) => void,
): ServiceCredentials {
  function token(from: string, to: string) {
    const value = createHmac("sha256", secret)
      .update(JSON.stringify(["gasboost:service:v1", from, to]))
      .digest("base64url");
    if (process.env.GITHUB_ACTIONS === "true") {
      process.stdout.write(`::add-mask::${value}\n`);
    }
    onToken?.(value);
    return value;
  }

  return {
    id: service.id,
    tokens: Object.fromEntries(
      (service.dependencies ?? []).map((id) => [id, token(service.id, id)]),
    ),
    trustedClients: (service.trustedClients ?? []).map((id) => ({
      id,
      tokenHash: createHash("sha256")
        .update(token(id, service.id))
        .digest("hex"),
    })),
  };
}

// Vite loadEnv logs resolved values under DEBUG=vite:env. Read only this key,
// using Vite file precedence and treating the value as literal key material.
async function readSecret(mode: string, directory: string | false) {
  if (process.env.GASBOOST_MASTER_SECRET !== undefined)
    return process.env.GASBOOST_MASTER_SECRET;
  if (!directory) return;
  for (const name of [
    `.env.${mode}.local`,
    `.env.${mode}`,
    ".env.local",
    ".env",
  ]) {
    const path = join(directory, name);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const value = parseEnv(await readFile(path, "utf8")).GASBOOST_MASTER_SECRET;
    if (value !== undefined) return value;
  }
}

// Keep secrets out of resolved Vite config (including debug dumps) and client defines.
export async function loadService(
  config: ResolvedConfig,
  envDir?: string,
  frontendServiceRoot?: string,
) {
  const explicit = frontendServiceRoot !== undefined;
  const projectRoot = explicit
    ? resolve(config.root, frontendServiceRoot)
    : config.root;
  if (!explicit && !existsSync(join(projectRoot, "gasboost.config.ts"))) return;
  const { service } = await loadGasboostConfig({ projectRoot });
  if (!service) {
    if (explicit)
      throw new Error("frontendServiceRoot requires a service configuration.");
    return;
  }

  const directory = envDir
    ? resolve(projectRoot, envDir)
    : explicit
      ? projectRoot
      : config.envDir;
  const secret = (await readSecret(config.mode, directory)) ?? "";
  if (!secret || secret.trim().length < 32) {
    throw new Error("GASBOOST_MASTER_SECRET requires at least 32 characters.");
  }
  const tokens = new Set<string>();
  const credentials = deriveCredentials(service, secret, (value) =>
    tokens.add(value),
  );
  // Only outgoing plaintext and incoming hashes may appear in GAS chunks.
  const permitted = [
    ...Object.values(credentials.tokens),
    ...credentials.trustedClients.map((client) => client.tokenHash),
  ].filter((value): value is string => value !== undefined);
  for (const value of permitted) tokens.delete(value);
  const forbidden = [secret, ...tokens];
  return createGuard(config, credentials, forbidden, permitted);
}

// Frontend builds always check reserved references, even without a service.
async function createGuard(
  config: ResolvedConfig,
  credentials?: ServiceCredentials,
  forbidden: string[] = [],
  permitted: string[] = [],
) {
  const privateValues = [...forbidden, ...permitted];

  function check(text: string, backend = false) {
    const values = backend ? forbidden : privateValues;
    if (
      text.includes("GASBOOST_MASTER_SECRET") ||
      (!backend && text.includes("GASBOOST_SERVICE")) ||
      values.some((value) => text.includes(value))
    ) {
      throw new Error("Gasboost service credentials cannot be exposed here.");
    }
  }

  check(JSON.stringify([config.env, config.define]));
  if (config.publicDir && existsSync(config.publicDir)) {
    for (const file of await readdir(config.publicDir, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (file.isFile())
        check(await readFile(join(file.parentPath, file.name), "utf8"));
    }
  }

  return {
    check,
    checkBundle(
      options: Rolldown.NormalizedOutputOptions,
      bundle: Rolldown.OutputBundle,
      backend: boolean,
    ) {
      if (credentials && options.sourcemap)
        throw new Error("Disable sourcemaps for service builds.");
      for (const output of Object.values(bundle)) {
        check(output.fileName);
        if (output.type === "chunk") check(output.code, backend);
        else
          check(
            typeof output.source === "string"
              ? output.source
              : Buffer.from(output.source).toString(),
          );
      }
    },
    async transform(code: string, id: string, backend: boolean) {
      check(code, backend);
      if (credentials && backend && code.includes("GASBOOST_SERVICE")) {
        const result = await transformWithOxc(code, id, {
          define: { GASBOOST_SERVICE: JSON.stringify(credentials) },
          sourcemap: false,
        });
        return result.code;
      }
    },
    redact(text: string) {
      for (const value of privateValues) {
        text = text.replaceAll(value, "[redacted]");
      }
      return text;
    },
  };
}

export type Service = Awaited<ReturnType<typeof loadService>>;

export function createFrontendPlugin(
  envDir?: string,
  frontendServiceRoot?: string,
): Plugin {
  let guard: Awaited<ReturnType<typeof createGuard>>;
  return {
    name: "gasboost:frontend",
    apply: "build",
    enforce: "post",
    async configResolved(config) {
      guard =
        (await loadService(config, envDir, frontendServiceRoot)) ??
        (await createGuard(config));
    },
    transform: {
      order: "pre",
      handler(code) {
        guard.check(code);
      },
    },
    generateBundle: {
      order: "post",
      handler(options, bundle) {
        guard.checkBundle(options, bundle, false);
      },
    },
  };
}

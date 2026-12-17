import { access } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  GasboostConfig,
  GasboostServiceConfig,
  GasboostFirebaseConfig,
  NormalizedGasboostConfig,
} from "./GasboostConfig.js";
import { ModuleLoader } from "./ModuleLoader.js";

export async function loadGasboostConfig({
  projectRoot,
}: {
  readonly projectRoot: string;
}): Promise<NormalizedGasboostConfig> {
  const configPath = resolve(projectRoot, "gasboost.config.ts");

  try {
    await access(configPath);
  } catch {
    throw new Error(`Gasboost config was not found: ${configPath}`);
  }

  const configModule = await new ModuleLoader(projectRoot).import<{
    readonly default?: unknown;
  }>("gasboost.config.ts");
  const config = configModule.default;

  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error(
      "gasboost.config.ts must export a Gasboost config as the default export.",
    );
  }

  return normalizeGasboostConfig(config as GasboostConfig);
}

export function normalizeGasboostConfig(
  config: GasboostConfig,
): NormalizedGasboostConfig {
  const migration = config.migration;
  if (
    migration !== undefined &&
    (migration === null ||
      typeof migration !== "object" ||
      typeof migration.source !== "string" ||
      !migration.source.trim() ||
      typeof migration.out !== "string" ||
      !migration.out.trim())
  ) {
    throw new Error(
      "Gasboost migration config requires nonblank source and out paths.",
    );
  }

  const realtimeDatabase = config.firebase?.realtimeDatabase ?? config.rtdb;
  const firebase: GasboostFirebaseConfig | undefined =
    realtimeDatabase === undefined
      ? config.firebase
      : { ...config.firebase, realtimeDatabase };

  return {
    ...(config.service === undefined
      ? {}
      : { service: validateService(config.service) }),
    ...(config.appsScript === undefined
      ? {}
      : { appsScript: config.appsScript }),
    ...(firebase === undefined ? {} : { firebase }),
    ...(migration === undefined ? {} : { migration }),
  };
}

function validateService(
  service: GasboostServiceConfig,
): GasboostServiceConfig {
  // Match auth's TrustedClientVerifier. Reserve __proto__ for JS object literals.
  const validId = (id: unknown) =>
    typeof id === "string" &&
    id !== "__proto__" &&
    /^[a-zA-Z0-9._-]{1,128}$/.test(id);

  if (
    !service ||
    typeof service !== "object" ||
    Array.isArray(service) ||
    Object.keys(service).some(
      (key) => !["id", "dependencies", "trustedClients"].includes(key),
    ) ||
    !validId(service.id)
  ) {
    throw new Error("Invalid Gasboost service configuration or id.");
  }

  for (const field of ["dependencies", "trustedClients"] as const) {
    const peers = service[field];
    if (peers === undefined) continue;
    if (
      !Array.isArray(peers) ||
      new Set(peers).size !== peers.length ||
      peers.includes(service.id) ||
      !Array.from(peers).every(validId)
    ) {
      throw new Error(`Invalid or duplicate service id in service.${field}.`);
    }
  }
  return service;
}

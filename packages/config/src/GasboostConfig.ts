export type GasboostAppsScriptConfig = {
  readonly type: "webapp";
  readonly rootDir?: string;
};

export type GasboostRtdbConfig = {
  readonly source: string;
  readonly out: string;
};

export type GasboostMigrationConfig = {
  readonly source: string;
  readonly out: string;
};

export type GasboostFirebaseConfig = {
  readonly realtimeDatabase?: GasboostRtdbConfig;
};

export type GasboostServiceConfig = {
  readonly id: string;
  readonly dependencies?: readonly string[];
  readonly trustedClients?: readonly string[];
};

export type GasboostConfig = {
  readonly service?: GasboostServiceConfig;
  readonly appsScript?: GasboostAppsScriptConfig;
  readonly firebase?: GasboostFirebaseConfig;
  readonly migration?: GasboostMigrationConfig;
  /** @deprecated Use firebase.realtimeDatabase instead. */
  readonly rtdb?: GasboostRtdbConfig;
};

export type NormalizedGasboostConfig = {
  readonly service?: GasboostServiceConfig;
  readonly appsScript?: GasboostAppsScriptConfig;
  readonly firebase?: GasboostFirebaseConfig;
  readonly migration?: GasboostMigrationConfig;
};

export function defineGasboostConfig(config: GasboostConfig): GasboostConfig {
  return config;
}

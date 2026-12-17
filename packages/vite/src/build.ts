import { loadService, type Service } from "./service";
import { AppsScriptDescription } from "@gasboost/app";
import type { Plugin, ResolvedConfig } from "vite";
import { createGasboostConfig } from "./config";
import type { GasboostOptions } from "./gasboost";
import { createGlobalCode } from "./globals";
import { loadAppsScript } from "./loadAppsScript";

export function createBuildPlugin(options: GasboostOptions): Plugin {
  let service: Service;
  let config: ResolvedConfig;
  let analysis: AppsScriptDescription;

  return {
    name: "gasboost:build",
    apply: "build",

    config() {
      return createGasboostConfig(options);
    },

    async configResolved(resolvedConfig) {
      service = await loadService(resolvedConfig);
      config = resolvedConfig;
    },

    transform(code, id) {
      return service?.transform(code, id, true);
    },

    async buildStart() {
      try {
        analysis = await loadAppsScript(options, config, service);
      } catch (error) {
        if (!service) throw error;
        throw new Error("Failed to evaluate the Gasboost service entry.");
      }
    },

    generateBundle: {
      order: "post",
      handler(options, bundle) {
        const globalCode = createGlobalCode(analysis);

        for (const output of Object.values(bundle)) {
          if (output.type === "chunk" && output.isEntry) {
            output.code = `${globalCode}\n\n${output.code}`;
          }
        }
        service?.checkBundle(options, bundle, true);
      },
    },
  };
}

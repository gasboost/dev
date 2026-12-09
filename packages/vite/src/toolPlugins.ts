import type { Plugin } from "vite";
import { toolSchemaPlugin } from "./toolSchemaPlugin";

export interface AgentOptions {
  tsconfig?: string;
}

export interface McpOptions {
  tsconfig?: string;
}

export function agent(options: AgentOptions = {}): Plugin {
  return toolSchemaPlugin("agent", options.tsconfig);
}

export function mcp(options: McpOptions = {}): Plugin {
  return toolSchemaPlugin("mcp", options.tsconfig);
}

import type { Plugin } from "vite";
import { ToolSchemaPlugin } from "./toolSchemaPlugin";

export interface AgentOptions {
  tsconfig?: string;
}

export interface McpOptions {
  tsconfig?: string;
}

export function agent(options: AgentOptions = {}): Plugin {
  return new ToolSchemaPlugin("agent", options.tsconfig).plugin();
}

export function mcp(options: McpOptions = {}): Plugin {
  return new ToolSchemaPlugin("mcp", options.tsconfig).plugin();
}

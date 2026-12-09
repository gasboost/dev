import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { build, type Plugin } from "vite";
import { expect, test, vi } from "vitest";
import { agent, gasboost, mcp } from "../src";
import { getBuildOutputs } from "./helper";

const fixtures = resolve("tests/fixtures");
const tsconfig = resolve(fixtures, "tool-schemas.tsconfig.json");

function bundleCode(result: Awaited<ReturnType<typeof build>>) {
  const bundle = getBuildOutputs(result).find((output) => output.type === "chunk" && output.isEntry);
  if (bundle?.type !== "chunk") throw new Error("Expected a JavaScript entry bundle.");
  return bundle.code;
}

test.each([false, true])("MCP GAS POST validates generated schemas (gasboost build = %s)", async (withGasboost) => {
  const entry = resolve(fixtures, "mcp-post.ts");
  const result = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [mcp({ tsconfig }), ...(withGasboost ? [gasboost({ entry }).build] : [])],
    build: {
      write: false,
      ...(withGasboost ? {} : { lib: { entry, name: "McpPost", formats: ["iife"] } }),
    },
  });

  const doPost = runInNewContext(`${bundleCode(result)}\ndoPost;`, {
    module: { exports: {} },
    ContentService: {
      MimeType: { JSON: "JSON" },
      createTextOutput: (body: string) => ({ setMimeType: () => body }),
    },
  }, { contextCodeGeneration: { strings: false, wasm: false } });

  const request = (method: string, params?: unknown) => JSON.parse(doPost({
    parameter: { path: "mcp" },
    parameters: { path: ["mcp"] },
    postData: { contents: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) },
  }));

  const { tools } = request("tools/list").result;
  expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["profile", "flags", "ping", "select", "echo"]);
  expect(tools[0]).toMatchObject({
    inputSchema: {
      type: "object",
      required: ["name", "mode", "address"],
      additionalProperties: false,
      properties: {
        name: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["full", "short"] },
        address: { type: "object", properties: { zip: { type: "number" } } },
      },
    },
    outputSchema: {
      type: "object",
      required: ["label", "zip"],
      properties: { label: { type: "string" }, zip: { type: "number" } },
    },
  });
  for (const index of [1, 2, 4]) expect(tools[index]).not.toHaveProperty("outputSchema");
  expect(tools[3].outputSchema).toMatchObject({ type: "object", anyOf: [
    { properties: { text: { type: "string" } }, required: ["text"] },
    { properties: { number: { type: "number" } }, required: ["number"] },
  ] });
  expect(tools[2].inputSchema).toEqual({ type: "object", properties: {}, required: [], additionalProperties: false });

  const call = (name: string, args: unknown) => request("tools/call", { name, arguments: args });
  const input = { name: "Taro", mode: "full", address: { zip: 100 } };
  expect(call("profile", input).result.structuredContent).toEqual({ label: "Taro", zip: 100 });
  expect(call("profile", { ...input, mode: "other" }).result.isError).toBe(true);
  expect(call("profile", { ...input, name: "bad" }).error.code).toBe(-32603);
  expect(call("flags", { active: true }).result.content[0].text).toBe("[true]");
  expect(call("ping", {}).result.content).toEqual([]);
  expect(call("select", { text: true }).result.structuredContent).toEqual({ text: "yes" });
  expect(call("select", { text: false }).result.structuredContent).toEqual({ number: 1 });
  expect(call("echo", { value: "text" }).result.content[0].text).toBe("text");
});

test.each([false, true])("agent() keeps async and generic handlers working (gasboost build = %s)", async (withGasboost) => {
  const entry = resolve(fixtures, "agent-tools.ts");
  const result = await build({
    configFile: false,
    logLevel: "silent",
    plugins: [agent({ tsconfig }), ...(withGasboost ? [gasboost({ entry }).build] : [])],
    build: {
      write: false,
      ...(withGasboost ? {} : { lib: { entry, name: "AgentTools", formats: ["iife"] } }),
    },
  });

  const api = runInNewContext(`${bundleCode(result)}\nglobalThis;`);
  expect(api.tools.search.parameters).toMatchObject({
    type: "object",
    properties: { query: { type: "string" }, filters: { type: "object" } },
    required: ["query"],
  });
  expect(api.tools.generic.parameters.properties).toEqual({ id: { type: "string" } });
  expect(api.tools.ping.parameters.properties).toEqual({});
  const create = vi.fn()
    .mockReturnValueOnce({
      id: "resp_1",
      output: [{ type: "function_call", call_id: "call_1", name: "search", arguments: '{"query":"preserved"}' }],
    })
    .mockReturnValueOnce({
      id: "resp_2",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Found" }] }],
    });

  await expect(api.createAgent({ create }).run("search")).resolves.toMatchObject({
    output: "Found",
    calls: [{ name: "search", status: "success", result: "preserved" }],
  });
  expect(create.mock.calls[0][0].tools[0].parameters).toEqual(api.tools.search.parameters);
  expect(create.mock.calls[1][0].input).toEqual([{
    type: "function_call_output",
    call_id: "call_1",
    output: "preserved",
  }]);
  expect(api.unrelated).toBe(42);
});

test.each([
  ["async (_input: {}) => ({ ok: true })", /must return synchronously/],
  ["(_input: {}) => ({ then: () => null })", /must return synchronously/],
  ["(_input: { bad: Date }) => null", /Tool "example": Property "bad": .*Unsupported JSON Schema type/],
  ["(_input: {}) => Math.random() ? { ok: true } : null", /cannot mix object results/],
  ["(_input: {}) => null, inputSchema: { type: 'object' }", /Generated field "inputSchema" is already declared/],
])("mcp() reports a source diagnostic for %s", async (handler, diagnostic) => {
  const entry = resolve(fixtures, "mcp-post.ts");
  const fixture: Plugin = {
    name: "replace-mcp-fixture",
    enforce: "pre",
    transform(_code, id) {
      if (id === entry) return `
        import { McpServer } from "@gasboost/mcp";
        export const server = new McpServer({ name: "test", version: "1" })
          .tool("example", { description: "Example", handler: ${handler} });
      `;
    },
  };

  await expect(build({
    configFile: false,
    logLevel: "silent",
    plugins: [fixture, mcp({ tsconfig })],
    build: { write: false, lib: { entry, name: "Test", formats: ["iife"] } },
  })).rejects.toThrow(diagnostic);
});

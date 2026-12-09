import { AppsScriptAgent, type OpenAIAgentConfig } from "@gasboost/agent";
import { AppsScript } from "@gasboost/app";
import { toolDefine as define } from "@gasboost/tool";

const api = { search: async (input: { query: string; filters?: { tags: string[] } }) => input.query };
const generic = <T extends { id: string }>(input: T) => input.id;
const tools = define({
  search: { description: "Search", handler: api.search },
  generic: { description: "Generic", handler: generic },
  ping: { description: "Ping", handler: () => "pong" },
});

function toolDefine(value: number) {
  return value;
}

Object.assign(globalThis, {
  tools,
  unrelated: toolDefine(42),
  createAgent: (responses: OpenAIAgentConfig["responses"]) => new AppsScriptAgent({
    tools,
    llm: { provider: "openai", model: "gpt-5", responses },
  }),
});
export default new AppsScript();

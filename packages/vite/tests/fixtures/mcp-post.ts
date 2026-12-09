import { AppsScript, AppsScriptRouter, type AppsScriptPostRequest } from "@gasboost/app-mcp-test";
import { McpServer as Server } from "@gasboost/mcp";
import { extraTools, profileTool } from "./mcp-handlers";

const server = new Server({ name: "test", version: "1" })
  .tool("profile", profileTool)
  .tools(extraTools)
  .tools({
    select: {
      description: "Return one of two object shapes",
      handler: (input: { text: boolean }): { text: string } | { number: number } =>
        input.text ? { text: "yes" } : { number: 1 },
    },
    echo: {
      description: "Echo",
      handler(input: { value: string }) {
        return input.value;
      },
    },
  });

const router = new AppsScriptRouter<AppsScriptPostRequest>()
  .route("mcp", (request, context) => server.handle(request, context));

export default new AppsScript().post((request, context) =>
  router.dispatch(request.query("path"), request, context),
);

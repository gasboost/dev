import type { AppsScriptContext } from "@gasboost/app-mcp-test";
import { mcpToolDefine } from "@gasboost/mcp";

type ProfileInput = {
  name: string;
  tags?: string[];
  mode: "full" | "short";
  address: { zip: number };
};
type ProfileOutput = { label: string; zip: number };

function profile(input: ProfileInput, _context: AppsScriptContext): ProfileOutput {
  return {
    // Simulate a bad response from an external service despite declared types.
    label: input.name === "bad" ? (0 as unknown as string) : input.name,
    zip: input.address.zip,
  };
}

export const profileTool = { description: "Profile", handler: profile };

export const extraTools = mcpToolDefine({
  flags: {
    description: "Flags",
    handler: (input: { active: boolean }) => [input.active],
  },
  ping: { description: "Ping", handler: (): void => {} },
});

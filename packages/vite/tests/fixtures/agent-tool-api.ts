// @gasboost/tool@0.1.0 on npm omits dist. Model its public identity helper.
export function toolDefine<const T extends Record<string, {
  description: string;
  handler: (...args: any[]) => unknown;
}>>(tools: T): T {
  return tools;
}

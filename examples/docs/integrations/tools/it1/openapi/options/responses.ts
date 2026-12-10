// OmegaApiToolsOptions: `maxResponseTextChars` and `maxResponseBinaryBytes` cap what a response
// puts in the tool result; `timeoutMs` bounds each request.
import { apiTools, type ToolExecutionContext } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";

export async function main(baseUrl: string, context: ToolExecutionContext) {
  const tools = apiTools(SHOP_API, {
    baseUrl,
    credentials: { bearerAuth: "sk-demo" },
    maxResponseTextChars: 60, // (1)
    maxResponseBinaryBytes: 1024, // (2)
    timeoutMs: 500 // (3)
  });
  const tool = (name: string) => tools.find((item) => item.name === name)!;
  const report = await tool("dailyReport").execute({}, context);
  const label = await tool("getLabel").execute({ path: { id: "A-1" } }, context);
  return { report, label };
}

if (process.argv[1] === import.meta.filename) console.log(await main("http://127.0.0.1:8080/v1", {} as ToolExecutionContext));

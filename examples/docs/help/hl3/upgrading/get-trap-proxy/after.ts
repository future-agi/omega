import { agent, createOmega, defineTool, type ModelProvider } from "@omega/core";
import { opsModel } from "./ops-model.ts";

export async function main(model: ModelProvider = opsModel(), reviewed = { approved: true }) {
  const cleared: string[] = [];
  const clearCache = defineTool({
    name: "clear_cache",
    description: "Clear the shared cache.",
    inputSchema: { type: "object", properties: {} },
    annotations: { destructive: true },
    execute: async () => (cleared.push("cache"), { cleared: true })
  });
  const ops = agent({ id: "ops", name: "Ops", instructions: "Clear the cache when asked.", model: model.id, tools: ["clear_cache"] });
  const app = createOmega({
    providers: [model],
    tools: [clearCache],
    agents: [ops],
    // A plain object with the reviewer's answer.
    approveTool: () => ({ approved: reviewed.approved })
  });

  const result = await app.run("ops", "Clear the cache.");
  return { cleared, calls: result.toolResults };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

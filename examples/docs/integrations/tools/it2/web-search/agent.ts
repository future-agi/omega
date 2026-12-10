// Web search: the smallest agent that searches. createDefaultWebSearchTool picks a provider from
// the environment (Brave here, because its key is set) and always returns a tool named web_search.
import { createDefaultWebSearchTool, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const webSearch = createDefaultWebSearchTool({ env }); // (1)

  const result = await runAgent(
    {
      name: "Researcher",
      instructions: "Search the web, then answer in one sentence and cite the URL you used.",
      model: "openai:gpt-4o-mini",
      tools: [webSearch] // (2) read-only and low risk: no approval gate or sandbox needed
    },
    "Which Node.js release added the built-in test runner?"
  );
  for (const call of result.toolResults) {
    const found = call.content as { backend?: string; resultCount?: number };
    console.log(`${call.name}: ${found.backend}, ${found.resultCount} results`); // (3)
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();

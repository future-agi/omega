// Wikipedia and arXiv: give an agent read-only tools to look things up, with no key and no account.
// The tools send your User-Agent, cap every result, and space arXiv calls 3 seconds apart.
import { createWikipediaArxivTools, runAgent } from "@omega/core";

export async function main() {
  const tools = createWikipediaArxivTools({
    userAgent: "my-research-bot/1.0 (ops@example.org)" // (1) name your app and a contact
  });

  const result = await runAgent(
    {
      name: "Researcher",
      instructions: "Look the topic up on Wikipedia and arXiv, then answer in two sentences.",
      model: "openai:gpt-4o-mini",
      tools // (2) read-only and low risk: they run with no approval handler
    },
    "Who introduced the transformer architecture, and in which paper?"
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "ok" : call.error}`); // (3)
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();

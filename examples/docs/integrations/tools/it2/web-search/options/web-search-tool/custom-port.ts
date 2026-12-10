// Your own search backend: implement WebSearchPort, and createWebSearchTool turns it into the same
// web_search tool the built-in providers give. deadlineMs bounds each search.
import { createWebSearchTool, runAgent } from "@omega/core";
import type { ToolDefinition, WebSearchPort } from "@omega/core";

const HANDBOOK = [
  {
    title: "Expenses",
    url: "https://handbook.example.com/expenses",
    snippet: "Submit receipts within 30 days."
  },
  {
    title: "Travel",
    url: "https://handbook.example.com/travel",
    snippet: "Book trains for trips under 4 hours."
  }
];

const handbookSearch: WebSearchPort = {
  id: "handbook-search", // (1)
  async search(query, opts) {
    const words = query.toLowerCase().split(/\s+/);
    const hits = HANDBOOK.filter((page) =>
      words.some((word) => page.snippet.toLowerCase().includes(word))
    );
    return hits.slice(0, opts?.count ?? 5); // (2)
  }
};

const stalledSearch: WebSearchPort = {
  id: "stalled-search",
  search: () => new Promise(() => {}) // never answers
};

export async function main() {
  const ask = (webSearch: ToolDefinition) =>
    runAgent(
      {
        name: "Handbook helper",
        instructions: "Search the handbook, then answer in one sentence.",
        model: "openai:gpt-4o-mini",
        tools: [webSearch]
      },
      "How long do I have to submit receipts?"
    );

  const answered = await ask(createWebSearchTool(handbookSearch)); // (3) no approval needed
  const timedOut = await ask(createWebSearchTool(stalledSearch, { deadlineMs: 200 })); // (4)
  for (const run of [answered, timedOut]) {
    console.log(`web_search -> ${JSON.stringify(run.toolResults[0]!.content)}`);
  }
  return { answered, timedOut };
}

if (process.argv[1] === import.meta.filename) await main();

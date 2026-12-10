// ToolDefinition.projectResultForModel: send the model a smaller view of a result, keep the full one.
import { runAgent, tool } from "@omega/core";

const LIBRARY = Array.from({ length: 40 }, (_, n) => ({
  id: `paper-${n + 1}`,
  title: `Retrieval study ${n + 1}`,
  abstract: "A long abstract the model does not need to read. ".repeat(20)
}));

export const searchPapers = tool({
  name: "search_papers",
  description: "Search the paper library. Returns the number of hits and the top three.",
  inputSchema: { query: "string" },
  annotations: { readOnly: true },
  execute: ({ query }: { query: string }) => ({
    query,
    hits: LIBRARY.filter((paper) => paper.title.toLowerCase().includes(query.toLowerCase()))
  }),
  projectResultForModel: (output) => { // (1)
    const { hits } = output as { hits: { id: string; title: string }[] };
    return { total: hits.length, top: hits.slice(0, 3).map(({ id, title }) => ({ id, title })) };
  }
});

export async function main() {
  const result = await runAgent(
    {
      name: "Research helper",
      instructions: "Search, then name the top paper.",
      model: "openai:gpt-4o-mini",
      tools: [searchPapers]
    },
    "Find papers on retrieval."
  );
  return result; // (2)
}

if (process.argv[1] === import.meta.filename) await main();

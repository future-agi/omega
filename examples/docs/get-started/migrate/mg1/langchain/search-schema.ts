// A Zod schema ported to JSON Schema. LangChain's search_database tool takes
// z.object({ query: z.string().describe(...), limit: z.number().describe(...) }); here `limit` is
// optional, to show where `.optional()` goes. The runtime checks every call against this schema.
import { runAgent, tool } from "@omega/core";

export const searchDatabase = tool({
  name: "search_database",
  description: "Search the customer database for records matching the query.",
  inputSchema: {
    type: "object", // (1)
    properties: {
      query: { type: "string", description: "Search terms to look for" }, // (2)
      limit: { type: "integer", description: "Maximum number of results to return" }
    },
    required: ["query"], // (3)
    additionalProperties: false
  },
  execute: ({ query, limit = 10 }: { query: string; limit?: number }) =>
    `Found ${limit} results for '${query}'`
});

export async function main() {
  const result = await runAgent(
    {
      name: "Customer search",
      instructions: "Use search_database to answer.",
      model: "openai:gpt-4o-mini",
      tools: [searchDatabase]
    },
    "How many customers are named Ada?"
  );
  for (const call of result.toolResults) {
    console.log(`${call.name} ok=${call.ok} ${call.ok ? call.content : call.error}`); // (4)
  }
  return result;
}

if (process.argv[1] === import.meta.filename) await main();

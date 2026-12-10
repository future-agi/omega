import { OmegaFinalResponseRequiredError, runAgent, tool } from "@omega/core";

export const searchDocs = tool({
  name: "search_docs",
  description: "Search the product docs.",
  inputSchema: { query: "string" },
  annotations: { readOnly: true },
  execute: ({ query }: { query: string }) => ({ query, hits: ["Install with pnpm."] })
});

export async function main(maxTurns = 8) {
  try {
    const result = await runAgent(
      {
        name: "Docs helper",
        instructions: "Search the docs, then answer in one sentence.",
        model: "openai:gpt-4o-mini",
        tools: [searchDocs]
      },
      "How do I install Omega?",
      { maxTurns } // (1)
    );
    return result.content;
  } catch (error) {
    if (error instanceof OmegaFinalResponseRequiredError) {
      console.error(`${error.code}: ${error.reason} at turn ${error.turn}`); // (2)
    }
    throw error;
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());

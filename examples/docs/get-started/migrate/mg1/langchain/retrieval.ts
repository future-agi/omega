// LangChain's retrieval pipeline, ported. Ingestion does the loader, the text splitter and
// addDocuments in one call: the Markdown is split by heading into chunks in a memory store. A tool
// that searches the store replaces the retriever tool, and the model decides when to call it.
import { runAgent, tool } from "@omega/core";
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";

export const POLICY = `# Travel policy

## Flights

Book economy class for flights under six hours. Business class needs a director's approval.

## Hotels

A hotel night costs at most 180 EUR in Europe and 250 USD in North America.

## Meals

Meals are covered up to 60 EUR a day. Keep every receipt.
`;

export async function main() {
  const store = new InMemoryMemoryStore(); // (1)
  const receipt = await ingestMemoryDocument({ // (2)
    id: "travel-policy",
    fileName: "travel-policy.md",
    text: POLICY,
    binding: { scope: "org", orgId: "acme" }, // (3)
    provenance: { sourceUri: "file:///travel-policy.md", channel: "upload", actor: "docs-team" }
  }, { store });

  const retrieve = tool({
    name: "retrieve",
    description: "Retrieve travel policy passages related to a query.",
    inputSchema: { query: "string" },
    execute: async ({ query }: { query: string }) => {
      const hits = await store.search({
        text: query, scopes: ["org"], orgId: "acme", limit: 2 // (4)
      });
      return hits.map((hit) => hit.record.content);
    }
  });

  const result = await runAgent(
    {
      name: "Policy assistant",
      instructions: "Answer travel questions from what the retrieve tool returns.",
      model: "openai:gpt-4o-mini",
      tools: [retrieve] // (5)
    },
    "How much can I spend on a hotel night?"
  );
  console.log(`${receipt.chunkCount} chunks`);
  for (const call of result.toolResults) console.log(`retrieved: ${JSON.stringify(call.content)}`);
  console.log(`answer: ${result.content}`);
  return { store, receipt, result };
}

if (process.argv[1] === import.meta.filename) await main();

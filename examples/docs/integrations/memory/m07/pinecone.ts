// The smallest PineconeMemoryStore program: write two records to an existing serverless index and
// recall one. The index host and the API key come from the environment.
import { PineconeMemoryStore } from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main() {
  const { PINECONE_INDEX_HOST, PINECONE_API_KEY } = process.env;
  if (!PINECONE_INDEX_HOST || !PINECONE_API_KEY) {
    throw new Error("Set PINECONE_INDEX_HOST and PINECONE_API_KEY.");
  }
  const store = await PineconeMemoryStore.open({
    pinecone: { host: PINECONE_INDEX_HOST, apiKey: PINECONE_API_KEY } // (1)
  });
  for (const note of NOTES) {
    await store.put({ ...note, scope: "workspace", workspaceId: "acme", tags: [] }); // (2)
  }
  const hits = await store.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();

// The smallest UpstashVectorMemoryStore program: write two records to an Upstash Vector index and
// recall one. The index's REST URL and token come from the environment.
import { UpstashVectorMemoryStore } from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main() {
  const { UPSTASH_VECTOR_REST_URL, UPSTASH_VECTOR_REST_TOKEN } = process.env;
  if (!UPSTASH_VECTOR_REST_URL || !UPSTASH_VECTOR_REST_TOKEN) {
    throw new Error("Set UPSTASH_VECTOR_REST_URL and UPSTASH_VECTOR_REST_TOKEN.");
  }
  const store = await UpstashVectorMemoryStore.open({
    upstash: { url: UPSTASH_VECTOR_REST_URL, token: UPSTASH_VECTOR_REST_TOKEN } // (1)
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

// Keep agent memory in OpenSearch: open the store on a cluster, write two records, recall one.
import { OpenSearchMemoryStore, type OpenSearchStoreOptions } from "@omega/memory";

const LOCAL: OpenSearchStoreOptions = { opensearch: { url: "http://127.0.0.1:9200" } };

export async function main(options: OpenSearchStoreOptions = LOCAL) {
  const store = await OpenSearchMemoryStore.open(options); // (1)
  console.log(`OpenSearch ${store.serverVersion}`); // (2)
  const note = { scope: "agent" as const, agentId: "triage", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Tickets tagged billing go to the finance queue." });
  await store.put({ ...note, content: "Close duplicate tickets with a link to the original." });

  const query = { text: "Where do billing tickets go?", scopes: ["agent" as const] };
  const hits = await store.search({ ...query, agentId: "triage" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();

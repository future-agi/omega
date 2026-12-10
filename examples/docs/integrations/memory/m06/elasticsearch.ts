// Keep agent memory in Elasticsearch: open the store on a cluster, write two records, recall one.
import { ElasticMemoryStore, type ElasticStoreOptions } from "@omega/memory";

const LOCAL: ElasticStoreOptions = { elastic: { url: "http://127.0.0.1:9200" } };

export async function main(options: ElasticStoreOptions = LOCAL) {
  const store = await ElasticMemoryStore.open(options); // (1)
  const note = { scope: "workspace" as const, workspaceId: "ops", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Pager duty hands over at 09:00 every Monday." }); // (2)
  await store.put({ ...note, content: "The status page lives at status.example.com." });

  const query = { text: "When does pager duty hand over?", scopes: ["workspace" as const] };
  const hits = await store.search({ ...query, workspaceId: "ops" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();

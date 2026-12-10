// The two index names come from `indexPrefix`, lowercased the way the server requires; a prefix the
// server would reject is refused before any request.
import { ElasticMemoryStore, type ElasticFetchClientOptions } from "@omega/memory";

export async function main(elastic: ElasticFetchClientOptions = {}) {
  const store = await ElasticMemoryStore.open({ elastic, indexPrefix: "Acme_Memory" }); // (1)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Acme closes its books on the 5th." });
  const records = await store.list();
  await store.close();

  const opening = ElasticMemoryStore.open({ elastic, indexPrefix: "acme memory" }); // (2)
  const refused = await opening.then(() => "opened", (error: Error) => error.message);
  return { records, refused };
}

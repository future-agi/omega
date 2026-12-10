// The two index names come from `indexPrefix`, lowercased and checked by the same rule as the
// Elasticsearch store.
import { OpenSearchMemoryStore, type OpenSearchFetchClientOptions } from "@omega/memory";

export async function main(opensearch: OpenSearchFetchClientOptions = {}) {
  const store = await OpenSearchMemoryStore.open({ opensearch, indexPrefix: "Support-Bot" }); // (1)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Refunds are processed within five days." });
  const records = await store.list();
  await store.close();
  return records;
}

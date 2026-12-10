// `vectorDimensions` is the width the store falls back to when the index's `/info` reports none.
import { UpstashVectorMemoryStore, type UpstashVectorFetchClientOptions } from "@omega/memory";

export async function main(upstash: UpstashVectorFetchClientOptions) {
  const refused = await UpstashVectorMemoryStore.open({ upstash }).then(
    () => "opened",
    (error: Error) => error.message
  ); // (1)
  const store = await UpstashVectorMemoryStore.open({ upstash, vectorDimensions: 4 }); // (2)
  const content = "Rows carry a 4-wide placeholder.";
  await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  await store.close();
  return { refused };
}

// Bring your own transport: log each statement's first word and how long the graph took.
// The store only needs executeQuery(query, parameters).
import {
  NeptuneAnalyticsMemoryStore,
  createNeptuneAnalyticsFetchClient,
  type NeptuneAnalyticsFetchClientOptions as GraphOptions,
  type NeptuneAnalyticsTransport
} from "@omega/memory";

export async function main(neptuneAnalytics: GraphOptions) {
  const inner = createNeptuneAnalyticsFetchClient(neptuneAnalytics); // (1)
  const log: string[] = [];
  const client: NeptuneAnalyticsTransport = {
    async executeQuery(query, parameters) {
      const started = Date.now();
      try {
        return await inner.executeQuery(query, parameters);
      } finally {
        log.push(`${query.split(" ")[0]} ${Date.now() - started}ms`); // (2)
      }
    }
  };
  const store = await NeptuneAnalyticsMemoryStore.open({ client }); // (3)
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close();
  return log;
}

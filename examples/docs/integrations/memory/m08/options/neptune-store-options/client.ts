// Bring your own transport: retry a statement once when the cluster answers with a throttling or
// server error. The store only needs openCypher(query, parameters).
import {
  NeptuneMemoryStore,
  createNeptuneFetchClient,
  type NeptuneFetchClientOptions,
  type NeptuneTransport
} from "@omega/memory";

export async function main(neptune: NeptuneFetchClientOptions) {
  const inner = createNeptuneFetchClient(neptune); // (1)
  let retries = 0;
  const client: NeptuneTransport = {
    async openCypher(query, parameters) {
      try {
        return await inner.openCypher(query, parameters);
      } catch (error) {
        if (!/-> (429|5\d\d)/.test(String(error))) throw error; // (2)
        retries += 1;
        return inner.openCypher(query, parameters);
      }
    }
  };
  const store = await NeptuneMemoryStore.open({ client }); // (3)
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  const listed = (await store.list()).map((record) => record.content);
  await store.close();
  return { listed, retries };
}

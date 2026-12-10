// Send writes to a control-plane host of your choosing, such as a private endpoint, while reads go
// to the deployed index's query host.
import {
  VertexVectorSearchMemoryStore,
  type VertexVectorSearchStoreOptions as IndexOptions
} from "@omega/core";

export async function main(index: IndexOptions) {
  const store = await VertexVectorSearchMemoryStore.open({
    ...index,
    controlBaseUrl: "https://us-central1-aiplatform.private.example.com" // (1)
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  const listed = (await store.list()).map((record) => record.content);
  await store.close();
  return listed;
}

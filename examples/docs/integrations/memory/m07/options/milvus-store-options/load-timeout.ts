// `loadTimeoutMs` bounds how long `open` waits for Milvus to finish loading a collection.
import { MilvusMemoryStore, type MilvusFetchClientOptions } from "@omega/memory";

export async function main(milvus: MilvusFetchClientOptions) {
  const started = Date.now();
  const outcome = await MilvusMemoryStore.open({ milvus, loadTimeoutMs: 1_000 }).then(
    () => "opened",
    (error: Error) => error.message
  ); // (1)
  return { outcome, waitedMs: Date.now() - started };
}

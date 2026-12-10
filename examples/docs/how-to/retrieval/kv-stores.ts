import { join } from "node:path";
import {
  createParentDocumentRetriever, docStoreFromByteStore, embeddingCacheStoreFromByteStore, InMemoryVectorStore,
  LocalFileStore, RedisByteStore, withEmbeddingCache,
  type BatchMemoryEmbedder, type Doc, type RedisCommandClient,
} from "@omega/core";

/** An embedder that counts its calls, so a cache hit is visible. */
export type CountingEmbedder = BatchMemoryEmbedder & { callCount(): number };

/** Open the two durable stores under one directory: cached vectors and parent documents. */
export function openStores(root: string) {
  return {
    // (1) one file per key; a new LocalFileStore on the same rootPath sees the same data
    vectors: embeddingCacheStoreFromByteStore(new LocalFileStore({ rootPath: join(root, "vectors") }), { namespace: "docs-v1" }),
    parents: docStoreFromByteStore(new LocalFileStore({ rootPath: join(root, "parents") }), { namespace: "docs-v1" }),
  };
}

/** Embed through the durable cache: only texts the cache has not seen reach the embedder. */
export function cachedEmbedder(embedder: CountingEmbedder, root: string) {
  return withEmbeddingCache(embedder, openStores(root).vectors, { namespace: "tenant-a" }); // (2)
}

/** Keep parent documents on disk while small child chunks are searched. */
export async function indexParents(embedder: CountingEmbedder, root: string, docs: Doc[]) {
  const retriever = createParentDocumentRetriever({
    vectorStore: new InMemoryVectorStore({ embedder }),
    docStore: openStores(root).parents, // (3) parents survive a restart; the child index here does not
    childSplitter: (doc) => doc.pageContent.split(". ").map((sentence) => ({ pageContent: sentence, metadata: {} })),
  });
  return retriever.addDocuments(docs);
}

/** The same contract over Redis: a key prefix and an expiry for every write. */
export function redisStore(client: RedisCommandClient) {
  return new RedisByteStore(client, { keyPrefix: "app:kv:", ttlSeconds: 3600 }); // (4)
}

/** Run twice over one directory, as a restart would, and print what the second run did not have to redo. */
export async function main(root: string, embedder: CountingEmbedder, client: RedisCommandClient) {
  const texts = ["Refunds take 14 days.", "Cancel from Billing."];
  await cachedEmbedder(embedder, root).embedBatch(texts, "document");
  const first = embedder.callCount();
  await cachedEmbedder(embedder, root).embedBatch(texts, "document");
  const second = embedder.callCount() - first;
  const [parentId] = await indexParents(embedder, root, [{ pageContent: "Refunds take 14 days. Cancel from Billing.", metadata: { page: "help" } }]);
  const [kept] = await openStores(root).parents.mget([parentId!]);
  const store = redisStore(client);
  await store.mset([["note:1", new TextEncoder().encode("hello")]]);
  const keys: string[] = [];
  for await (const key of store.yieldKeys("note:")) keys.push(key);
  console.log(`first run: ${first} embedder call(s); after a restart: ${second}`);
  console.log(`parent after a restart: ${kept?.pageContent}`);
  console.log(`redis keys: ${keys.join(", ")}`);
  return { first, second, kept, keys };
}

// Point a store at its bucket and its pair of indexes, and state the dimension you expect.
import { S3VectorsMemoryStore, type S3VectorsFetchClientOptions } from "@omega/memory";

export async function main(s3Vectors: S3VectorsFetchClientOptions) {
  const store = await S3VectorsMemoryStore.open({
    s3Vectors,
    vectorBucketName: "acme-agent-memory", // (1)
    indexPrefix: "support-memory", // (2)
    vectorDimensions: 3 // (3)
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  const listed = (await store.list()).map((record) => record.content);
  await store.close();

  const refused = await S3VectorsMemoryStore.open({
    s3Vectors,
    vectorBucketName: "acme-agent-memory",
    indexPrefix: "support-memory",
    vectorDimensions: 768 // (4)
  }).then(() => "opened", (error: Error) => error.message);
  return { listed, refused };
}

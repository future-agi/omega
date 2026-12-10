// Bring your own transport: count the S3 Vectors operations each call costs.
// The store only needs request(operation, body).
import {
  S3VectorsMemoryStore,
  createS3VectorsFetchClient,
  type S3VectorsFetchClientOptions,
  type S3VectorsTransport
} from "@omega/memory";

export async function main(s3Vectors: S3VectorsFetchClientOptions) {
  const inner = createS3VectorsFetchClient(s3Vectors); // (1)
  const counts = new Map<string, number>();
  const client: S3VectorsTransport = {
    request(operation, body) {
      counts.set(operation, (counts.get(operation) ?? 0) + 1); // (2)
      return inner.request(operation, body);
    }
  };
  const store = await S3VectorsMemoryStore.open({ client, vectorBucketName: "acme-agent-memory" });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.search({ text: "receipts", scopes: ["global"] });
  await store.close();
  return Object.fromEntries(counts);
}

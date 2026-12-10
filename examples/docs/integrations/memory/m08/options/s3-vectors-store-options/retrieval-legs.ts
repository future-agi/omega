// Turn on all three extra legs for an S3 Vectors store; the vectors are stored in the bucket.
import {
  S3VectorsMemoryStore,
  type MemoryEmbedder,
  type S3VectorsFetchClientOptions
} from "@omega/memory";

const NOTES = [
  "Invoices above 50,000 USD need a second signature.",
  "Invoices are archived after seven years.",
  "Priya Raman leads Project Atlas.",
  "Project Atlas ships to customers in October."
];

export async function main(embedder: MemoryEmbedder, s3Vectors: S3VectorsFetchClientOptions) {
  const store = await S3VectorsMemoryStore.open({
    s3Vectors,
    vectorBucketName: "acme-agent-memory",
    embedder, // (1)
    embeddingWeight: 120, // (2)
    graph: true, // (3)
    lexical: true // (4)
  });
  for (const content of NOTES) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const indexed = await store.indexVectors(); // (5)
  const ask = (text: string) => store.search({ text, scopes: ["global"] });
  const semantic = await ask("who must sign the big bills"); // (6)
  const keyword = await ask("invoices signature");
  const multiHop = await ask("What is Priya Raman working on?"); // (7)
  await store.close();
  return { indexed, semantic, keyword, multiHop };
}

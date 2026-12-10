// MemoryIngestOptions: `chunking` passes MemoryChunkOptions to the chunker, for every ingest door.
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";

const policy = {
  id: "travel-policy",
  text: [1, 2, 3, 4, 5, 6].map((n) => `Rule ${n}: book travel through the portal.`).join("\n\n"),
  binding: { scope: "org", orgId: "acme" },
  provenance: { sourceUri: "file:///travel.txt", channel: "upload", actor: "hr" }
} as const;

export async function main() {
  const store = new InMemoryMemoryStore();
  const whole = await ingestMemoryDocument(policy, { store }); // (1)
  const split = await ingestMemoryDocument(policy, {
    store,
    chunking: { targetTokens: 20, maxTokens: 40, overlapTokens: 0 } // (2)
  });
  const stored = (await store.list("org")).length;
  return { whole: whole.chunkCount, split: split.chunkCount, stored };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

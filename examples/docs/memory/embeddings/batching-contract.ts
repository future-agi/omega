// How the memory layer turns a batch of texts into vectors, and what it does with a short batch.
import { embedTextsBatched, type MemoryEmbedder } from "@omega/memory";

export async function main() {
  const calls = { embed: 0, embedMany: 0 };
  const vector = (text: string) => [text.length, 1];
  const shortBatch: MemoryEmbedder = {
    id: "short-batch",
    embed(text) {
      calls.embed += 1;
      return vector(text);
    },
    async embedMany(texts) {
      calls.embedMany += 1;
      return texts.slice(1).map((text) => ({ vector: vector(text) })); // (1)
    }
  };
  const result = await embedTextsBatched(shortBatch, ["alpha", "beta", "gamma"], "document");
  return { calls, lengths: result.map((entry) => entry.vector[0]) }; // (2)
}

if (process.argv[1] === import.meta.filename) console.log(await main());

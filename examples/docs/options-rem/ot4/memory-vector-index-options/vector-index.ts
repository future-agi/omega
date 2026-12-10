// MemoryVectorIndexOptions: createMemoryVectorIndex(options) embeds each distinct candidate text
// once, keeps the vector in the process, and, with a `store`, across processes.
import {
  createMemoryVectorIndex,
  createMemoryVectorStore,
  type MemoryEmbedder
} from "@omega/memory";

/** A stand-in embedder that records each text it embeds. */
export function countingEmbedder(id?: string) {
  const texts: string[] = [];
  const embedder: MemoryEmbedder = {
    ...(id !== undefined ? { id } : {}),
    embed(text) {
      texts.push(text);
      return [text.length, [...text].reduce((sum, char) => sum + char.charCodeAt(0), 0)];
    }
  };
  return { embedder, texts };
}

const candidates = new Map([
  ["mem-1", "Lives in Lisbon"],
  ["mem-2", "Prefers email"],
  ["mem-3", "Lives in Lisbon"]
]);

export async function main() {
  const store = createMemoryVectorStore(); // (1)
  const first = countingEmbedder("hash-v1");
  const index = createMemoryVectorIndex({ embedder: first.embedder, store }); // (2)
  await index.embedTexts(candidates);
  await index.embedTexts(candidates); // (3)
  for (const turn of [1, 2]) await index.embedQuery(`Where does the user live? (${turn})`); // (4)

  const restarted = countingEmbedder("hash-v1"); // (5)
  await createMemoryVectorIndex({ embedder: restarted.embedder, store }).embedTexts(candidates);

  const anonymous = countingEmbedder(); // (6)
  const anonymousStore = createMemoryVectorStore();
  const unnamed = createMemoryVectorIndex({ embedder: anonymous.embedder, store: anonymousStore });
  await unnamed.embedTexts(candidates);

  const tight = countingEmbedder("hash-v1");
  const tightIndex = createMemoryVectorIndex({
    embedder: tight.embedder,
    maxInProcessVectors: 1 // (7)
  });
  await tightIndex.embedTexts(candidates);
  await tightIndex.embedTexts(candidates);

  const sizes = { stored: store.size, anonymousStored: anonymousStore.size };
  return { first, restarted, anonymous, tight, ...sizes };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

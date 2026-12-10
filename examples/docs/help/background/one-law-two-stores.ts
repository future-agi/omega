// The ranking law lives above the store: the same records and query give byte-identical results
// from the in-process store and from a store that keeps each record as a JSON string in SQLite.
import {
  InMemoryMemoryStore,
  SqliteVectorMemoryStore,
  seedMemoryStoreExact,
  type MemoryEmbedder,
  type MemoryQuery
} from "@omega/memory";

const TOPICS = [
  ["freeze", "freezes", "deploy", "ship", "release"],
  ["holiday", "christmas", "december", "january"]
];
const topics: MemoryEmbedder = {
  id: "topics-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return TOPICS.map((topic) => words.filter((word) => topic.includes(word)).length);
  }
};

export async function main() {
  const legs = { embedder: topics, graph: true, lexical: true }; // (1)
  const reference = new InMemoryMemoryStore(legs);
  const notes = [
    "Deploy freezes run from December 20 to January 3.",
    "The staging cluster restarts nightly.",
    "Ada approves releases during the freeze."
  ];
  for (const content of notes) {
    await reference.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }

  const sqlite = await SqliteVectorMemoryStore.open(":memory:", legs); // (2)
  await seedMemoryStoreExact(sqlite, await reference.exportSnapshot()); // (3)
  await sqlite.indexVectors(); // (4)

  const query: MemoryQuery = {
    text: "Can we ship on Christmas Eve?",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", includeDiagnostics: true }
  };
  const inMemory = await reference.search(query);
  const inSqlite = await sqlite.search(query);
  await sqlite.close();

  const identical = JSON.stringify(inMemory) === JSON.stringify(inSqlite); // (5)
  console.log(`in-memory: ${inMemory.length} results; sqlite-vector: ${inSqlite.length} results`);
  console.log(`byte-identical: ${identical}`);
  for (const { score, signals, record } of inSqlite) {
    const embedding = Number(signals?.embeddingScore ?? 0); // (6)
    const sum = `${(score - embedding).toFixed(4)} base + ${embedding.toFixed(4)} embedding`;
    console.log(`${score.toFixed(4)} = ${sum}  ${record.content}`);
  }
  return { inMemory, inSqlite, identical };
}

if (process.argv[1] === import.meta.filename) await main();

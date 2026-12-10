// Turn on the embedding and BM25 legs for a Neo4j store; the vectors are stored in Neo4j.
import { Neo4jMemoryStore, type MemoryEmbedder } from "@omega/memory";

const NOTES = [
  "Invoices above 50,000 USD need a second signature.",
  "Invoices are archived after seven years.",
  "Espresso machines get descaled every March."
];

export async function main(embedder: MemoryEmbedder, url = "http://127.0.0.1:7474") {
  const store = await Neo4jMemoryStore.open({
    neo4j: { url },
    embedder, // (1)
    embeddingWeight: 120, // (2)
    lexical: true // (3)
  });
  for (const content of NOTES) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const indexed = await store.indexVectors(); // (4)
  const ask = (text: string) => store.search({ text, scopes: ["global"] });
  const semantic = await ask("who must sign the big bills"); // (5)
  const keyword = await ask("invoices signature"); // (6)
  await store.close();
  return { indexed, semantic, keyword };
}

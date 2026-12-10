// What fails loudly and what degrades: a bad graph setting throws, a failing selector or vector
// backend falls back to the retrieval order, and a failing embedder fails the search.
import { InMemoryMemoryStore, MemoryGraphError, type MemoryQuery } from "@omega/memory";

const query: MemoryQuery = {
  text: "refund approval",
  scopes: ["workspace"],
  workspaceId: "acme",
  retrieval: { mode: "hybrid", answerTimeSelection: true, selectionPool: 3 },
  limit: 1
};
async function fill(store: InMemoryMemoryStore) {
  for (const content of ["Refund approval needs a manager.", "Refund emails use a template."]) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  return store;
}

export async function main() {
  const badGraph = await fill(new InMemoryMemoryStore({ graph: { depth: -1 } }));
  const graphError = await badGraph.search(query).catch((error: unknown) => error); // (1)

  const selector = { id: "flaky", select: async () => { throw new Error("model timed out"); } };
  const [selected] = await (await fill(new InMemoryMemoryStore({ selector }))).search(query); // (2)

  const vectorSource = { vectorSearch: async () => { throw new Error("index offline"); } };
  const offline = await fill(new InMemoryMemoryStore({ vectorSource }));
  const fellBack = await offline.search(query); // (3)

  const embedder = { id: "down", embed: async () => { throw new Error("embedder offline"); } };
  const embedError = await (await fill(new InMemoryMemoryStore({ embedder }))).search(query)
    .catch((error: unknown) => error); // (4)

  const code = graphError instanceof MemoryGraphError ? graphError.code : "no error";
  console.log(`graph depth -1: ${code}`);
  console.log(`selector threw: ${selected?.selection?.fallback}, ${selected?.selection?.error}`);
  console.log(`vector source threw: ${fellBack.length} result, ${fellBack[0]?.record.content}`);
  console.log(`embedder threw: ${embedError instanceof Error ? embedError.message : "no error"}`);
  return { graphError, selected, fellBack, embedError };
}

if (process.argv[1] === import.meta.filename) await main();

// Where the store gets its FAISS index class: `indexConstructor` passes one directly; `loadModule`
// returns the package, and `indexClass` names the class to take from it.
import {
  FaissMemoryStore,
  type FaissIndexConstructor,
  type MemoryEmbedder,
  type MemoryStoreOptionalModuleLoader
} from "@omega/memory";

export async function main(
  embedder: MemoryEmbedder,
  IndexClass: FaissIndexConstructor,
  loadModule: MemoryStoreOptionalModuleLoader,
  sidecarPath = "./omega-faiss.json"
) {
  const direct = await FaissMemoryStore.open(sidecarPath, {
    embedder,
    indexConstructor: IndexClass // (1)
  });
  const loaded = await FaissMemoryStore.open(sidecarPath, {
    embedder,
    loadModule, // (2)
    indexClass: "IndexFlatL2" // (3)
  });
  const content = "Invoices above 50,000 USD need a second signature.";
  await direct.put({ scope: "global", content, tags: [], importance: 0.5 });
  await direct.indexVectors();
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  const found = [(await direct.search(query)).length, (await loaded.search(query)).length];

  const refused = await FaissMemoryStore.open(sidecarPath, { loadModule, indexClass: "IndexHNSW" })
    .then(() => "opened", (error: Error) => error.message); // (4)
  return { found, refused };
}

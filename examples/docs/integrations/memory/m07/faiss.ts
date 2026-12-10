// The smallest FaissMemoryStore program: write two records to a sidecar file and recall one. It
// needs the optional package `faiss-napi`, which Omega does not install.
import { FaissMemoryStore } from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main(sidecarPath = "./omega-faiss.json") {
  const store = await FaissMemoryStore.open(sidecarPath); // (1)
  for (const note of NOTES) {
    await store.put({ ...note, scope: "workspace", workspaceId: "acme", tags: [] }); // (2)
  }
  const hits = await store.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();

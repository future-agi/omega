// MemoryFeedSpec: what one sync is called, whose it is, who ran it, and how much it may write.
import { InMemoryMemoryStore, ingestMemoryFeed, type MemorySourcePuller } from "@omega/memory";

const notes: MemorySourcePuller = {
  id: "notes-api",
  sourceKind: "api",
  async *pull() {
    for (const key of ["onboarding", "travel", "expenses"]) {
      yield { key, source: { uri: `https://notes.test/${key}.md`, text: `# ${key}\n\nSee HR.` } };
    }
  }
};

export async function main() {
  const store = new InMemoryMemoryStore();
  const receipt = await ingestMemoryFeed(
    notes,
    {
      feedId: "hr-notes", // (1)
      binding: { scope: "org", orgId: "acme" },
      actor: "nightly-sync",
      tags: ["hr"], // (2)
      kind: "procedural",
      importance: 0.8,
      maxDocuments: 2 // (3)
    },
    { store }
  );
  const [record] = await store.list("org");
  return {
    ok: receipt.ok,
    documentIds: receipt.documents.map((document) => document.documentId),
    warning: receipt.warnings[0],
    record: { kind: record?.kind, importance: record?.importance, tags: record?.tags }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

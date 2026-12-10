// Ingest a Markdown document into memory: chunks by heading, bound to one tenant, with provenance.
import { readFile } from "node:fs/promises";
import { InMemoryMemoryStore, ingestMemoryConversation, ingestMemoryDocument } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const text = await readFile(new URL("./fixtures/handbook.md", import.meta.url), "utf8");
  const handbook = {
    id: "handbook-2026", // (1)
    fileName: "handbook.md",
    text,
    binding: { scope: "org", orgId: "acme" }, // (2)
    provenance: { sourceUri: "file:///handbook.md", channel: "upload", actor: "hr-team" } // (3)
  } as const;

  const receipt = await ingestMemoryDocument(handbook, { store });
  console.log(`${receipt.documentId}: ${receipt.chunkCount} chunks as ${receipt.format}`);
  for (const record of await store.list("org")) {
    console.log(`  [${record.tags.join(" > ")}] ${record.content.slice(0, 48)}…`);
  }

  await ingestMemoryDocument(handbook, { store }); // (4)
  console.log(`after re-ingest: ${(await store.list("org")).length} records`);
  return receipt;
}

if (process.argv[1] === import.meta.filename && process.argv[2] !== "conversation") await main();

export async function importConversation() {
  const store = new InMemoryMemoryStore({ embedder: null });
  const binding = { scope: "user", ownerId: "gardener" } as const;
  const conversationId = "roof-garden";
  const participants = [{ id: "gardener", name: "Gardener" }];
  const sessions = [
    { sessionId: "planning", notes: ["Choose cedar planters.", "Reserve space for basil."] },
    { sessionId: "planting", notes: ["Fill both boxes with soil.", "Plant basil near the tap."] }
  ];
  const receipts = [];
  for (const { sessionId, notes } of sessions) {
    const turns = notes.map((content, turnIndex) => ({
      turnId: `${sessionId}-${turnIndex}`, turnIndex, speaker: "gardener", role: "user" as const, content
    }));
    receipts.push(await ingestMemoryConversation({ conversationId, sessionId, binding, participants, turns }, { store }));
  }
  const recap = await store.search({
    text: "What did we talk about?", scopes: ["user"], ownerId: binding.ownerId,
    limit: 4, retrieval: { mode: "keyword", sessionSummaries: true }
  });
  return { receipts, recap };
}

if (process.argv[1] === import.meta.filename && process.argv[2] === "conversation") {
  const { recap } = await importConversation();
  for (const { record } of recap) console.log(record.content);
}

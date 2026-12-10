// MemoryIngestOptions: `store` receives the chunks; `skipReplace` turns off the delete of the
// document's previous chunks, which is safe only on a store you know is empty.
import { InMemoryMemoryStore, ingestMemoryDocument } from "@omega/memory";

const doc = (text: string) => ({
  id: "faq",
  text,
  binding: { scope: "workspace", workspaceId: "acme" },
  provenance: { sourceUri: "file:///faq.md", channel: "upload", actor: "ops" }
} as const);

export async function main() {
  const store = new InMemoryMemoryStore(); // (1)
  await ingestMemoryDocument(doc("Support answers within one day."), { store });
  await ingestMemoryDocument(doc("Support answers within four hours."), { store }); // (2)
  const replaced = (await store.list("workspace")).map((record) => record.content);

  const later = doc("Support answers within two hours.");
  await ingestMemoryDocument(later, { store, skipReplace: true });
  const accumulated = (await store.list("workspace")).map((record) => record.content); // (3)
  return { replaced, accumulated };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

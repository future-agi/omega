// Challenge 1 of "Answer questions over your documents": the handbook changes. Ingest the new
// version under the same id, and the next answer quotes the new rule.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { ingestMemoryDocument, type MemoryStore } from "@future-agi/omega-memory";
import { ACME, ingestDocuments, openStore } from "../01-ingest.ts";
import { ask, QUESTION, withSources } from "../02-ask.ts";

export const NEW_HANDBOOK = `# Acme employee handbook

## Expenses

Expenses up to $1,000 need no approval. Expenses over $1,000 need director approval before you pay.
`;

export async function updateHandbook(store: MemoryStore, text: string) {
  return ingestMemoryDocument(
    {
      id: "handbook", // (1)
      title: "Employee handbook",
      text,
      binding: ACME,
      provenance: { sourceUri: "file:///docs/handbook.md", channel: "upload", actor: "hr-team" }
    },
    { store }
  );
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "document-qa-")), "memory.json")
) {
  const store = openStore(file);
  await ingestDocuments(store);
  await updateHandbook(store, NEW_HANDBOOK);
  const { answer, sources } = withSources(await ask(store, provider, QUESTION));
  console.log(`A: ${answer} (${sources.join("; ")})`);
  return store;
}

if (process.argv[1] === import.meta.filename) await main();

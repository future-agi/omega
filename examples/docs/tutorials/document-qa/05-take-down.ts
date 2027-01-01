// Tutorial "Answer questions over your documents", step 5: take a document down. Every chunk of
// it is erased and checked, its text is scrubbed from the store's operation log, and the agent
// can no longer quote it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { ingestDocumentIdOf, verifiablyDeleteMemory, type MemoryStore } from "@future-agi/omega-memory";
import { ingestDocuments, openStore } from "./01-ingest.ts";
import { ask, withSources } from "./02-ask.ts";

export async function takeDown(
  store: MemoryStore,
  documentId: string,
  request: { reason: string; requestedBy: string }
) {
  const records = await store.list();
  const chunks = records.filter((record) => ingestDocumentIdOf(record) === documentId); // (1)
  const reports = [];
  for (const chunk of chunks) {
    const report = await verifiablyDeleteMemory(store, chunk.id, request); // (2)
    if (!report.found || !report.verified || report.auditContentResidual) {
      throw new Error(`Erasure of ${chunk.id} from ${documentId} is incomplete.`); // (3)
    }
    reports.push(report);
  }
  return reports;
}

export const QUESTION = "Who do I call about a password reset out of hours?";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "document-qa-")), "memory.json")
) {
  const store = openStore(file);
  await ingestDocuments(store);
  const before = withSources(await ask(store, provider, QUESTION));
  console.log(`before: ${before.answer} (${before.sources.join("; ")})`);

  const reports = await takeDown(store, "it-help", {
    reason: "A personal phone number was published by mistake.",
    requestedBy: "privacy@acme.example"
  });
  const scrubbed = reports.every((report) => report.auditEntriesRedacted > 0);
  console.log(`erased ${reports.length} chunk(s) of it-help, operation log scrubbed: ${scrubbed}`);
  const leaked = (JSON.stringify({ records: await store.list(), operations: await store.listOperations() })).includes("912 000 111");
  console.log(`phone number in the store file: ${leaked}`);

  const after = withSources(await ask(store, provider, QUESTION));
  console.log(`after: ${after.answer}`);
  return { before, after, reports };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}

// Challenge 2 of "Answer questions over your documents": a second company's handbook in the same
// store. Its employees are shown only its chunks, and Acme's chunks are never itemized to them.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel, runAgent, type ModelProvider } from "@future-agi/omega-core";
import { explainMemoryRecall, ingestMemoryDocument, type MemoryQuery } from "@future-agi/omega-memory";
import { ingestDocuments, openStore } from "../01-ingest.ts";
import { qaAgent, withSources } from "../02-ask.ts";

export const GLOBEX_HANDBOOK = `# Globex staff guide

## Expenses

Every expense needs a receipt. Expenses over $200 need finance approval.
`;

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "document-qa-")), "memory.json")
) {
  const store = openStore(file);
  await ingestDocuments(store);
  await ingestMemoryDocument(
    {
      id: "handbook",
      title: "Staff guide",
      text: GLOBEX_HANDBOOK,
      binding: { scope: "org", orgId: "globex" }, // (1)
      provenance: { sourceUri: "file:///globex/guide.md", channel: "upload", actor: "globex-hr" }
    },
    { store }
  );
  const question = "Do I need approval for a $700 expense?";
  const result = await runAgent(qaAgent(provider.id), question, {
    providers: [provider],
    memory: store,
    run: { orgId: "globex", userId: "globex-employee-1" } // (2)
  });
  const { answer, sources } = withSources(result);
  console.log(`globex: ${answer} (${sources.join("; ")})`);
  const query: MemoryQuery = { text: question, scopes: ["org"], orgId: "globex", limit: 3 };
  const why = await explainMemoryRecall(store, query);
  console.log(`chunks the explanation counts: ${why.storeRecordCount}, Globex's own`);
  return { result, why };
}

if (process.argv[1] === import.meta.filename) await main();

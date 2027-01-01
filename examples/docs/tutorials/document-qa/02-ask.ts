// Tutorial "Answer questions over your documents", step 2: an agent recalls the company's chunks,
// answers from them and copies the [mem:...] tag of what it used. Your code turns each tag into
// a numbered source.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agent,
  createProviderFromModel,
  runAgent,
  type ModelProvider,
  type RunOutput
} from "@future-agi/omega-core";
import type { MemoryRecord, MemoryStore } from "@future-agi/omega-memory";
import { ingestDocuments, openStore } from "./01-ingest.ts";

export function qaAgent(model: string) {
  return agent({
    id: "docs-qa",
    name: "Docs Q&A",
    instructions:
      "Answer the employee's question from the memory context only. Quote the rule you used, " +
      "then copy its [mem:...] tag. If the memory context does not answer it, say so.",
    model,
    memory: { enabled: true, scopes: ["org"], topK: 3 } // (1)
  });
}

export async function ask(store: MemoryStore, provider: ModelProvider, question: string) {
  return runAgent(qaAgent(provider.id), question, {
    providers: [provider],
    memory: store, // (2)
    run: { orgId: "acme", userId: "employee-7" } // (3)
  });
}

/** Where a chunk came from: the file, then the section, row or page. */
export function sourceOf(record: MemoryRecord) {
  const ingest = record.metadata?.ingest as {
    sourceUri: string; headingPath: string[]; sourceUnit?: { label: string }
  };
  const file = ingest.sourceUri.split("/").at(-1);
  return `${file}, ${ingest.sourceUnit?.label ?? ingest.headingPath.at(-1)}`;
}

export function withSources(result: RunOutput) {
  const sources: string[] = [];
  const answer = String(result.content).replace(/\[mem:([^\]]+)\]/g, (tag, id: string) => {
    const record = result.memoriesRecalled?.find((candidate) => candidate.id === id); // (1)
    if (record === undefined) return tag;
    sources.push(sourceOf(record));
    return `[${sources.length}]`;
  });
  return { answer, sources };
}

export const QUESTION = "Do I need approval for a $700 expense?";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "document-qa-")), "memory.json")
) {
  const store = openStore(file);
  await ingestDocuments(store);
  const result = await ask(store, provider, QUESTION);
  const { answer, sources } = withSources(result);
  console.log(`Q: ${QUESTION}`);
  console.log(`A: ${answer}`);
  sources.forEach((source, index) => console.log(`[${index + 1}] ${source}`));
  return { result, store };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}

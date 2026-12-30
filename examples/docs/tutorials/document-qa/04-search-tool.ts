// Tutorial "Answer questions over your documents", step 4: retrieval as a tool. Instead of one
// recall before the first model call, the model searches the documents itself, as often as it
// needs, with its own search words.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, createProviderFromModel, runAgent, tool, type ModelProvider } from "@future-agi/omega-core";
import type { MemoryStore } from "@future-agi/omega-memory";
import { ingestDocuments, openStore } from "./01-ingest.ts";
import { sourceOf } from "./02-ask.ts";

export function searchDocuments(store: MemoryStore) {
  return tool({
    name: "search_documents",
    description: "Search the company's documents. Returns passages and where each is from.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true, risk: "low" },
    execute: async ({ query }: { query: string }, context) => {
      if (context.orgId === undefined) return { ok: false, error: "No company on this run." };
      const hits = await store.search({
        text: query,
        scopes: ["org"],
        orgId: context.orgId, // (1)
        limit: 2
      });
      const passages = hits.map((hit) => ({
        source: sourceOf(hit.record),
        text: hit.record.content
      }));
      return { ok: true, passages };
    }
  });
}

export function researchAgent(model: string, store: MemoryStore) {
  return agent({
    id: "docs-research",
    name: "Docs research",
    instructions:
      "Answer from the company's documents. Search them with search_documents, once for each " +
      "thing you need to know. Cite each fact with its source in brackets, as the tool gives it.",
    model,
    tools: [searchDocuments(store)] // (2)
  });
}

export const QUESTION =
  "I'm visiting the Oslo office next month. Which wifi network do I join, " +
  "and how early do I book travel?";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  file = join(mkdtempSync(join(tmpdir(), "document-qa-")), "memory.json")
) {
  const store = openStore(file);
  await ingestDocuments(store);
  const result = await runAgent(researchAgent(provider.id, store), QUESTION, {
    providers: [provider],
    run: { orgId: "acme", userId: "employee-7" } // (1)
  });
  const queries = result.messages.flatMap((message) => message.toolCalls ?? []);
  result.toolResults.forEach((call, index) => {
    const { passages } = call.content as { passages: { source: string }[] };
    const found = passages.map((passage) => passage.source);
    console.log(`search "${queries[index]?.arguments.query}" -> ${found.join(" | ")}`);
  });
  console.log(`A: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}

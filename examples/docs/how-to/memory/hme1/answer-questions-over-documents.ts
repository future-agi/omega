// How-to: answer questions over documents. Ingest a PDF, a CSV file and an HTML page into one
// tenant's memory, let an agent answer from the chunks it recalls, and resolve each citation in the
// answer to the file and the page or row it came from.
import { readFile } from "node:fs/promises";
import { agent, runAgent, type RunOutput } from "@omega/core";
import { InMemoryMemoryStore, ingestMemorySource, type MemoryStore } from "@omega/memory";

const ACME = { scope: "org", orgId: "acme" } as const;

export async function ingestFiles(store: MemoryStore, dir: URL) {
  for (const name of ["handbook.pdf", "offices.csv", "it-help.html"]) {
    const bytes = new Uint8Array(await readFile(new URL(name, dir)));
    const receipt = await ingestMemorySource(
      { uri: `file:///docs/${name}`, bytes, filename: name }, // (1)
      { id: name, binding: ACME, actor: "hr-team" }, // (2)
      { store }
    );
    console.log(`${name}: ${receipt.connectorId} connector, ${receipt.chunkCount} chunk(s)`);
  }
}

export const handbookQa = agent({
  name: "Handbook Q&A",
  instructions: "Answer from the memory context only. Quote the rule you used, then copy its " +
    "[mem:...] tag. If the memory context does not answer the question, say so.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["org"], topK: 3 } // (1)
});

export function withSources(result: RunOutput) {
  const sources: string[] = [];
  const answer = String(result.content).replace(/\[mem:([^\]]+)\]/g, (tag, id: string) => {
    const record = result.memoriesRecalled?.find((candidate) => candidate.id === id); // (1)
    if (record === undefined) return tag;
    const ingest = record.metadata?.ingest as {
      sourceUri: string; sourceUnit?: { label?: string }
    };
    sources.push(`${ingest.sourceUri}, ${ingest.sourceUnit?.label ?? "whole file"}`); // (2)
    return `[${sources.length}]`;
  });
  return { answer, sources };
}

export async function main(question = "Do I need approval for a 700 EUR expense?") {
  const store = new InMemoryMemoryStore();
  await ingestFiles(store, new URL("./fixtures/documents/", import.meta.url));
  const result = await runAgent(handbookQa, question, {
    memory: store,
    run: { orgId: "acme" } // (1)
  });
  const { answer, sources } = withSources(result);
  console.log(`A: ${answer}`);
  sources.forEach((source, index) => console.log(`[${index + 1}] ${source}`));
  return { result, answer, sources, store };
}

if (process.argv[1] === import.meta.filename) await main();

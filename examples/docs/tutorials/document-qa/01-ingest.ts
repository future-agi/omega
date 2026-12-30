// Tutorial "Answer questions over your documents", step 1: ingest a handbook, an office list and
// an intranet page into one company's memory. Each chunk records its tenant and its source.
// Each step is a complete program that imports what the steps before it built.
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileMemoryStore,
  ingestMemoryDocument,
  ingestMemorySource,
  type MemorySourceIngestReceipt,
  type MemoryStore
} from "@future-agi/omega-memory";

export const ACME = { scope: "org", orgId: "acme" } as const;
const DOCS = new URL("./docs/", import.meta.url);

export function openStore(file: string) {
  return new FileMemoryStore(file, { lexical: true, writeGate: { redactPii: false } }); // (1)
}

export async function ingestDocuments(store: MemoryStore) {
  const handbook = await ingestMemoryDocument(
    {
      id: "handbook", // (2)
      title: "Employee handbook",
      text: await readFile(new URL("handbook.md", DOCS), "utf8"),
      binding: ACME, // (3)
      provenance: { sourceUri: "file:///docs/handbook.md", channel: "upload", actor: "hr-team" }
    },
    { store, writeGate: { redactPii: false } }
  );
  const files: MemorySourceIngestReceipt[] = [];
  for (const name of ["offices.csv", "it-help.html"]) {
    const bytes = new Uint8Array(await readFile(new URL(name, DOCS)));
    const result = await ingestMemorySource(
      { uri: `file:///docs/${name}`, bytes, filename: name }, // (4)
      { id: name.replace(/\.\w+$/, ""), binding: ACME, actor: "hr-team" },
      { store, writeGate: { redactPii: false } }
    );
    files.push(result);
  }
  return { handbook, files };
}

export async function main(
  file = join(mkdtempSync(join(tmpdir(), "document-qa-")), "memory.json")
) {
  const store = openStore(file);
  const { handbook, files } = await ingestDocuments(store);
  console.log(`${handbook.documentId}: ${handbook.chunkCount} chunk(s), ${handbook.format}`);
  for (const file of files) {
    const dropped = file.droppedCount > 0 ? `, ${file.droppedCount} part(s) dropped` : "";
    const how = `${file.sourceFormat} via the ${file.connectorId} connector${dropped}`;
    console.log(`${file.documentId}: ${file.chunkCount} chunk(s), ${how}`);
  }
  return store;
}

if (process.argv[1] === import.meta.filename) await main();

// A custom puller: it reads every file in a directory and hands the bytes to the connectors.
// ingestMemoryFeed validates the binding before it pulls, and a failed file does not stop the rest.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryMemoryStore, ingestMemoryFeed, type MemorySourcePuller } from "@omega/memory";

export function directoryPuller(dir: string): MemorySourcePuller {
  return {
    id: "fs-directory",
    sourceKind: "filesystem", // (1)
    async *pull() {
      for (const name of (await readdir(dir)).sort()) {
        const path = join(dir, name);
        yield {
          key: name, // (2)
          source: { uri: `file:///shared/${name}`, bytes: await readFile(path), filename: name }
        };
      }
    }
  };
}

const corpus = fileURLToPath(new URL("./fixtures/corpus", import.meta.url));

export async function main(dir = corpus) {
  const store = new InMemoryMemoryStore();
  const receipt = await ingestMemoryFeed(
    directoryPuller(dir),
    { feedId: "acme-docs", binding: { scope: "org", orgId: "acme" }, actor: "nightly-sync" }, // (3)
    { store }
  );
  const { ok, documentCount, failureCount } = receipt;
  console.log(`ok: ${ok}, ${documentCount} written, ${failureCount} failed`);
  for (const outcome of receipt.documents) {
    const done = `${outcome.receipt?.chunkCount} chunks via ${outcome.receipt?.connectorId}`;
    console.log(`${outcome.documentId}: ${outcome.error?.split(" Ingestion")[0] ?? done}`); // (4)
  }
  return receipt;
}

if (process.argv[1] === import.meta.filename) await main();

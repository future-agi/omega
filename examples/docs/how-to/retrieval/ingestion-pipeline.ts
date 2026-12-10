import { join } from "node:path";
import {
  createIngestionPipeline, ingestionCacheFromByteStore, InMemoryRecordManager, InMemoryVectorStore, LocalFileStore, splitterTransformation,
  type BatchMemoryEmbedder, type Doc, type IngestionTransformation,
} from "@omega/core";

/** The embedder surface a vector store reads: a batch method and the vector length. */
export type DocsEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** Two help pages. `source` names the page, so a changed page replaces only its own chunks. */
export const pages: Doc[] = [
  { pageContent: "Refunds are issued within 14 days.\n\nCancel a subscription from Billing.", metadata: { source: "billing.md" } },
  { pageContent: "Reset a password from Settings.\n\nTurn on two-step sign-in under Security.", metadata: { source: "account.md" } },
];

/** A custom step: it labels each chunk and counts its calls, so a cache hit shows as no call. */
export function labelStep(calls: { count: number }): IngestionTransformation {
  return {
    name: "label",
    config: { label: "help" }, // part of the cache key: change it when the step changes
    transform: (nodes) => {
      calls.count += 1;
      return nodes.map((node) => ({ ...node, metadata: { ...node.metadata, label: "help" } }));
    },
  };
}

/** Keep the index in memory and the step cache on disk, so a new pipeline reuses the first run's entries. */
export function openStack(embedder: DocsEmbedder, cacheDir: string, calls: { count: number }) {
  const recordManager = new InMemoryRecordManager({ namespace: "help-centre", clock: () => performance.now() });
  const vectorStore = new InMemoryVectorStore({ embedder });
  const open = () => createIngestionPipeline({
    transformations: [splitterTransformation({ chunkSize: 40, chunkOverlap: 0, separators: ["\n\n"] }), labelStep(calls)], // (1) split, then label
    cache: ingestionCacheFromByteStore(new LocalFileStore({ rootPath: join(cacheDir, "steps") }), { namespace: "help-v1" }), // (2) one file per step output
    recordManager, // (3) the document store: content hashes decide add, skip and delete
    vectorStore,
  });
  return { open, vectorStore };
}

/** Run twice, edit one page, run again, and report what each run did. */
export async function main(embedder: DocsEmbedder, cacheDir: string) {
  const calls = { count: 0 };
  const { open, vectorStore } = openStack(embedder, cacheDir, calls);
  const report = (name: string, run: Awaited<ReturnType<ReturnType<typeof open>["run"]>>, before: number) =>
    console.log(`${name}: ${run.added} added, ${run.deleted} deleted, ${run.skipped} skipped, ${run.cacheHits} cache hits, ${calls.count - before} label calls`);
  const results = [];
  for (const [name, input] of [
    ["first run", pages],
    ["second run", pages],
    ["after an edit", [pages[0]!, { ...pages[1]!, pageContent: pages[1]!.pageContent.replace("Reset a password", "Change a password") }]],
  ] as const) {
    const before = calls.count;
    const run = await open().run([...input]);
    report(name, run, before);
    results.push(run);
  }
  const found = await vectorStore.similaritySearch("password", 1);
  console.log(`password: ${found[0]?.pageContent}`);
  return { results, calls, found };
}

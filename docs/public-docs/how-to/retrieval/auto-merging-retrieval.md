# Merge matching passages into their section
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/auto-merging.ts applies-to=sdk -->

Search small chunks for precision, and return the larger section when most of it matches. Use it when answers sit in long documents and a single sentence is too little context.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have an embedder with `embedBatch` and `dimensions`, such as `createVertexEmbedder` ([Embeddings](../../memory/embeddings.md)). The check below uses a stand-in embedder, so it needs no key and no network.
- Import the retriever from the `@omega/core` package root, as the example does.

`createParentDocumentRetriever` returns the whole parent of a hit. The auto-merging retriever returns a parent only when enough of its children match, and returns a single child otherwise.

## Steps

<!-- steps -->
### Split into levels

`splitHierarchical` cuts each document into two to four nested levels. Every chunk gets a stable id, and its text lies inside its parent's text. The example passes its own `splitter` so the levels are readable; without one, a recursive text splitter runs at each `chunkSizes` entry.

<!-- include: examples/docs/how-to/retrieval/auto-merging.ts#L8-L21 -->
```ts
/** One long guide: two sections of four sentences each. */
export const guide: Doc = {
  id: "guide",
  pageContent: [
    "Returns are free within 30 days.\nRefund goes to the original card.\nRefund takes 5 days to arrive.\nKeep the receipt.",
    "Standard shipping takes 3 days.\nExpress shipping takes 1 day.\nWe ship to 40 countries.\nTracking is sent by email.",
  ].join("\n\n"),
  metadata: { source: "help-centre" },
};

/** Split on blank lines for the middle level and on line breaks for the smallest, so the levels are readable. */
export function splitByLines(text: string, size: number): string[] {
  return text.split(size >= 100 ? "\n\n\n" : size >= 50 ? "\n\n" : "\n").filter((part) => part.length > 0);
}
```

### Index and search

`addDocuments` embeds only the smallest chunks and stores every larger chunk in the doc store (an in-memory store by default). `chunkSizes` lists two to four strictly decreasing sizes, each at least 16 (1). A parent is returned when the share of its children found is strictly greater than `mergeRatio` (2), so a ratio of 1 does not merge. `k` is the number of small chunks searched (3), from 1 to 100.

<!-- include: examples/docs/how-to/retrieval/auto-merging.ts#L23-L34 -->
```ts
/** Index the guide in three levels and return a retriever that searches `k` sentences. */
export async function createRetriever(embedder: DocsEmbedder, k: number) {
  const retriever = createAutoMergingRetriever({
    vectorStore: new InMemoryVectorStore({ embedder }),
    chunkSizes: [200, 80, 30], // (1) whole guide, section, sentence
    splitter: splitByLines,
    mergeRatio: 0.5, // (2) merge when more than half of a section matches
    k, // (3) sentences searched
  });
  await retriever.addDocuments([guide]);
  return retriever;
}
```

### Read the result

Each result carries `metadata.merged` and `metadata.mergedFrom`, the ids of the chunks it replaced. Merging repeats upward for at most `maxMergeRounds` passes, which defaults to the number of levels minus one. Results are deduplicated and ordered by score; a merged chunk scores as its best child.

<!-- include: examples/docs/how-to/retrieval/auto-merging.ts#L36-L44 -->
```ts
/** Ask one question that matches most of a section and one that matches a single sentence. */
export async function main(embedder: DocsEmbedder) {
  const many = await (await createRetriever(embedder, 3)).invoke("How do refunds work?");
  const one = await (await createRetriever(embedder, 1)).invoke("Is there express shipping?");
  for (const [name, docs] of [["many", many], ["one", one]] as const) {
    console.log(`${name}: ${docs.map((doc) => `${doc.metadata.merged ? "section" : "sentence"} of ${doc.pageContent.split("\n").length}`).join(", ")}`);
  }
  return { many, one };
}
```
<!-- /steps -->

<details><summary>Source</summary>

`createAutoMergingRetriever`, `splitHierarchical`, `leafChunks` and `AutoMergingRetrieverError` are in `packages/core/src/auto-merging-retriever.ts`, with their cases in `packages/core/src/auto-merging-retriever.test.ts`.

</details>

## Check that it works

From the repository root, run the example with the test's stand-in embedder. This prints the results without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/auto-merging.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/auto-merging.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/auto-merging.test.ts --example -->
```text
many: section of 4
one: sentence of 1
```

Three of the four refund sentences match, so the whole refund section comes back. One shipping sentence matches, which is a quarter of its section, so only that sentence returns. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

- **`AutoMergingRetrieverError` with code `invalid_options`:** `chunkSizes` must be two to four whole numbers, strictly decreasing, each at least 16. `mergeRatio` is above 0 and at most 1, and `k` is 1 to 100. A custom `splitter` must return nonempty pieces taken from its input. Options are read as own properties only. A document over 1,000,000 characters, or a call that would make more than 10,000 chunks across all levels, is refused before the work is done. Metadata must be cloneable: a function or symbol value is refused with the message "metadata must be cloneable."
- **Children come back unmerged although most of them match:** the parent is missing from the doc store, for example after a restart with an in-memory store. Pass `diagnostics` to receive a `missing_parent` event; the query itself does not throw.
- **Nothing merges:** raise `k` so more siblings are searched, or lower `mergeRatio`.

## Related

<!-- cards -->
- [Improve recall with query transforms](improve-recall-with-query-transforms.md): reshape the question before searching.
- [Combine keyword and vector search](hybrid-search.md): fuse BM25 and vector retrievers, then rerank.
- [Embeddings](../../memory/embeddings.md): the embedders a vector store can use.
<!-- /cards -->

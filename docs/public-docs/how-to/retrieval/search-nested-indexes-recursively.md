# Search nested indexes recursively
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/recursive-retriever.ts applies-to=sdk -->

Search a short summary index first, then follow each hit into the retriever, query engine or stored node it points at. Use it when you keep one summary per document and the document's chunks in a separate index.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have one retriever per index. Any object with `invoke(query)` works, such as `createBM25Retriever` or `asRetriever` over a vector store.
- The check below uses BM25 retrievers and a stand-in query engine, so it needs no model, key or network.

## Steps

<!-- steps -->
### Link summaries to their targets

`createIndexNode` makes a document whose metadata holds a target id (1). A link is a string id, not an object, because stores return copies of metadata.

<!-- include: examples/docs/how-to/retrieval/recursive-retriever.ts#L24-L31 -->
```ts
/** One summary per report, each linking to that report's chunk retriever, and one linking to the table. */
export function createSummaries(): RetrieverDocument[] {
  return [
    createIndexNode({ id: "s-2024", text: "Annual report 2024: revenue and headcount.", targetId: "report-2024" }), // (1)
    createIndexNode({ id: "s-2025", text: "Annual report 2025: revenue and headcount.", targetId: "report-2025" }),
    createIndexNode({ id: "s-table", text: "Finance table: revenue by year.", targetId: "table" }),
  ];
}
```

### Name the targets

The `root` target searches the summaries. Each other target is a retriever (2), a query engine (3) or a stored node, and is called with the same question.

<!-- include: examples/docs/how-to/retrieval/recursive-retriever.ts#L33-L45 -->
```ts
/** The root searches the summaries; each link is followed to the target it names. */
export function createNestedRetriever() {
  return createRecursiveRetriever({
    root: "summaries",
    targets: {
      summaries: { retriever: createBM25Retriever(createSummaries(), { k: 2 }) },
      "report-2024": { retriever: createBM25Retriever(chunks["report-2024"], { k: 1 }) }, // (2)
      "report-2025": { retriever: createBM25Retriever(chunks["report-2025"], { k: 1 }) },
      table: { queryEngine: financeTable }, // (3)
    },
    maxDepth: 3,
  });
}
```

### Search

`retrieve` returns the documents with the number of target calls and what was dropped. `invoke` returns only the documents, so the retriever also works as a route in [Route questions to the right source](route-questions-to-the-right-source.md) or a source in [Answer questions across sources](answer-questions-across-sources.md). Each document's `metadata.recursiveTrail` lists the targets it came through.

<!-- include: examples/docs/how-to/retrieval/recursive-retriever.ts#L47-L54 -->
```ts
/** Search the nested indexes and print each document with the targets it came through. */
export async function main(question = "What was the revenue in the 2025 report?") {
  const retriever = createNestedRetriever();
  const { documents, visits, dropped } = await retriever.retrieve(question);
  for (const doc of documents) console.log(`${doc.id}: ${doc.pageContent} [${(doc.metadata.recursiveTrail as string[]).join(" > ")}]`);
  console.log(`visits: ${visits}, dropped: ${JSON.stringify(dropped)}`);
  return documents;
}
```
<!-- /steps -->

<details><summary>Source</summary>

`createRecursiveRetriever`, `createIndexNode`, `RecursiveRetrieverError` and `RECURSIVE_RETRIEVER_LIMITS` are exported from `@omega/core` and defined in `packages/core/src/recursive-retriever.ts`, with their cases in `packages/core/src/recursive-retriever.test.ts`.

</details>

## Target kinds

| Target | Set | What a link to it yields |
| --- | --- | --- |
| Retriever | `{ retriever }` | Its results, walked again, so they may hold links. |
| Query engine | `{ queryEngine }` | One document: the answer as `pageContent`, `id` `query-engine:<id>`, and `metadata.sourceIds`. `ask(question, { signal })` is called; `SubQuestionEngine` and the graph and SQL answerers fit. |
| Node | `{ node }` | A copy of the stored document, walked again if it links further. |

## Limits and dropped counts

- 1 to 64 targets. Ids are 1 to 128 characters from letters, digits and `_ . : -`. The link key is `indexId` unless you set `linkKey`.
- `maxDepth` 1 to 8, default 4: the root's results are depth 1, and a link found at `maxDepth` is dropped (`dropped.depthLimit`).
- Each target is called at most once per run. A later link to it, a cycle included, is dropped (`dropped.cycles`).
- `maxResults` 1 to 200, default 20. A document with an id already returned is dropped (`dropped.duplicates`). Past `maxResults`, documents are dropped (`dropped.overLimit`) and no more targets are called.
- `maxVisits` 1 to 256, default 32, bounds target calls, the root included. The call past it is not made.
- The question is 1 to 32,768 characters. `includeTrail: false` leaves out `recursiveTrail`.

## Check that it works

From the repository root, run the example. This prints the results without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/recursive-retriever.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/recursive-retriever.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/recursive-retriever.test.ts --example -->
```text
r25-revenue: Revenue in 2025 was 12 million. [summaries > report-2025]
r24-revenue: Revenue in 2024 was 9 million. [summaries > report-2024]
visits: 3, dropped: {"cycles":0,"depthLimit":0,"duplicates":0,"overLimit":0}
```

Both report summaries match "revenue", so both are followed. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

Failures reject with `RecursiveRetrieverError`. Its message is fixed: it does not include the question, text, answer, link value or target id. Read `code` and `depth`.

- **`unknown_target`:** a link names an id that is not in `targets`.
- **`invalid_result`:** a link is not a string of 1 to 128 characters, a retriever returned something other than an array of documents (at most 1,000), or an answer is missing, over 100,000 characters or has more than 1,000 `sourceIds`.
- **`retrieval_failed` or `query_engine_failed`:** a target threw. The thrown error is the `cause`.
- **`max_visits_exceeded`:** the run needs more target calls than `maxVisits`. Raise it, or lower the number of links followed.
- **`invalid_options` or `invalid_query`:** check the limits above, that `root` is a retriever target and that each target sets exactly one of `retriever`, `queryEngine` and `node`.
- **`TypeError: createRecursiveRetriever: includeTrail must be true or false.`:** pass `true`, `false` or leave `includeTrail` out.
- **The call rejects with the abort reason:** the `signal` passed to the retriever or the call was aborted. No target is called after that.

## Related

<!-- cards -->
- [Route questions to the right source](route-questions-to-the-right-source.md): choose one retriever per question.
- [Answer questions across sources](answer-questions-across-sources.md): split a question over several retrievers.
<!-- /cards -->

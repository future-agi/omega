# Stream answers from a query engine
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/query-engine.ts applies-to=sdk -->

Retrieve documents, drop the weak ones and stream a cited answer as it is written. Use it when a UI should show text before the model finishes. For an answer in one piece, see [Answer from retrieved documents](answer-from-retrieved-documents.md).

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have a retriever, such as the BM25 retriever in the example or the one in [Combine keyword and vector search](hybrid-search.md).
- Have a model provider. The check below uses a streaming function model from `@omega/core/testing`, so it needs no key and no network.

`createQueryEngine`, `similarityCutoff` and `queryEngineTool` are exported from `@omega/core`.

## Steps

<!-- steps -->
### Build the engine

`createQueryEngine` takes a `retriever` and a `model`. Each post-processor in `postprocessors` runs in order on the retrieved documents, with the question. `similarityCutoff` (1) keeps documents whose `metadata.score` is a number of at least `minScore`, and drops unscored ones. The option `maxSources` (2) cuts the retrieved list before post-processing. The option `maxInputTokens` (3) bounds each model call.

Two more post-processors are exported from `@omega/core`:

- `keywordFilter` keeps documents that contain every `required` keyword and none of the `exclude` keywords. A keyword matches as a whole word, and letter case is ignored unless `caseSensitive` is true. For example, `keywordFilter({ required: ["refund"], exclude: ["draft"] })`.
- `neighborExpander` adds the chunks next to each hit, found by `metadata.sourceId` and `metadata.chunkIndex`. The `mode` is `"next"` (the default), `"previous"` or `"both"`, and `numNodes` is how many chunks to add on each side. For example, `neighborExpander({ store: createInMemoryDocumentLookup(chunks), numNodes: 1, mode: "both" })`. Put score-based post-processors before it, and keep `maxSources` large enough for the added chunks.

Both also work in `createContextualCompressionRetriever`.

<!-- include: examples/docs/how-to/retrieval/query-engine.ts#L36-L45 -->
```ts
/** Retrieve, drop weak matches, and answer with citations. */
export function buildEngine(model: ModelProvider) {
  return createQueryEngine({
    retriever: scoredRetriever(),
    model,
    postprocessors: [similarityCutoff({ minScore: 0.3 })], // (1) drop sources that match too little
    maxSources: 3, // (2) cut the retrieved list before post-processing
    maxInputTokens: 2_000, // (3) the most tokens one model call's prompt may hold
  });
}
```

Other post-processors fit the same slot: `createLlmListwiseReranker` reorders documents with a model, and `createEmbeddingsFilter` drops documents far from the question.

### Stream the answer

`streamQuery` (4) yields events in a fixed order. First comes one `sources` event. Then each model call gives a `call` event and its `text` events. Last comes one `done` event with the full response. Every `text` event carries its call number. A mode that makes several calls, such as `refine`, streams each one, and a UI shows the latest. Streamed text keeps the raw `[n]` markers (5). The answer in `done.response.answer` is authoritative: unknown citation numbers are removed from it, and `sourceIds` maps the cited numbers to document ids.

<!-- include: examples/docs/how-to/retrieval/query-engine.ts#L47-L66 -->
```ts
/** Stream one answer: the sources first, then each piece of text, then the full response. */
export async function main(model: ModelProvider, question = "How long do refunds take after a return?") {
  const engine = buildEngine(model);
  let pieces = 0;
  let text = "";
  for await (const event of engine.streamQuery(question)) { // (4) events arrive in order
    if (event.type === "sources") console.log(`sources: ${event.sources.map((source) => source.id).join(", ")}`);
    if (event.type === "text") {
      pieces += 1; // (5) a UI would append event.text here
      text += event.text;
    }
    if (event.type === "done") {
      console.log(`streamed: ${pieces} text events`);
      console.log(`answer: ${event.response.answer}`);
      console.log(`cited: ${event.response.sourceIds.join(", ")} (calls: ${event.response.calls})`);
      return { response: event.response, text, pieces };
    }
  }
  throw new Error("the stream ended without a response");
}
```

The producer waits for you between events, so a slow consumer does not make the engine buffer. Breaking out of the loop aborts the run. Without `stream()` on the provider, or with `streaming: false`, each call yields its whole text as one event. The method `query` returns the same response without events, and `retrieve` returns the sources without a model call.

### Give the engine to an agent

`queryEngineTool` wraps an engine as a read-only tool with the input `{ question }` and the output `{ answer, sourceIds }`. It passes the tool call's `signal` to the query.

<!-- include: examples/docs/how-to/retrieval/query-engine.ts#L68-L71 -->
```ts
/** The engine as a read-only tool an agent can call. */
export function buildTool(model: ModelProvider) {
  return queryEngineTool(buildEngine(model), { name: "ask_help_centre" });
}
```
<!-- /steps -->

<details><summary>Source</summary>

`createQueryEngine`, `similarityCutoff`, `queryEngineTool`, `QueryEngineError` and `QUERY_ENGINE_LIMITS` are in `packages/core/src/query-engine.ts`, with their cases in `packages/core/src/query-engine.test.ts`.

</details>

## Check that it works

From the repository root, run the example with the test's stand-in model. This prints the results without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/query-engine.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/query-engine.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/query-engine.test.ts --example -->
```text
sources: refunds
streamed: 10 text events
answer: Refunds are issued within 14 days of the return [1].
cited: refunds (calls: 1)
```

The cutoff dropped the three pages that match the question too little, so the model saw one numbered source and cited it.

## If something goes wrong

Every failure is a `QueryEngineError` with a `code` and, when it happened in one, a `stage`. Its message is fixed per code and does not contain the question, document text or model output.

- **`invalid_option`:** an option is missing or out of range, or `streaming` or `citations` is not `true` or `false`. Options inherited from a prototype are ignored.
- **`invalid_question`:** the question is not a non-blank string of at most 100,000 characters.
- **`retrieval_failed`:** the retriever threw or returned something that is not a list of documents.
- **`postprocess_failed`:** a post-processor threw or returned something that is not a list of `{ pageContent, metadata }` records, or more than `maxSources` of them.
- **`model_failed` or `model_declined`:** the model call failed, or the provider declined it. The provider's text is not forwarded.
- **`max_calls` or `budget_too_small`:** the answer needs more calls than `maxCalls`, or the prompt cannot hold any document text within `maxInputTokens`. Raise the limit or retrieve fewer sources.
- **`answer_too_large`:** a call streamed more than `maxAnswerChars`, or the answer is longer than it. The run is aborted.
- **`aborted`:** the engine's or the call's `signal` aborted, or you left a `streamQuery` loop early.

## Related

<!-- cards -->
- [Answer from retrieved documents](answer-from-retrieved-documents.md): synthesis modes, citations and budgets without a stream.
- [Answer questions across sources](answer-questions-across-sources.md): split a question over several sources.
<!-- /cards -->

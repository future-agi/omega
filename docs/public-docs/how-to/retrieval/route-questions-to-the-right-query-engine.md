# Route questions to the right query engine
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/router-query-engine.ts applies-to=sdk -->

Send each question to the query engine that can answer it, or to several, and get one cited answer. Use it when each source already has its own engine, with its own retriever, prompt or post-processing.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have one query engine per source, from `createQueryEngine` or any object with `query(question, { signal })` that returns a query engine response. A router is such an object, so routers nest.
- Have a model provider to choose with, or a selector object such as `embeddingSelector` ([Route questions to the right source](route-questions-to-the-right-source.md)). The check below uses a function model from the test file, so it needs no key and no network.

Import `createRouterQueryEngine` from the `@omega/core` package root.

## Steps

<!-- steps -->
### Give each source an engine and a description

The selector reads only the name and the description, so say what the engine answers. Here two BM25 retrievers (1) feed two query engines.

<!-- include: examples/docs/how-to/retrieval/router-query-engine.ts#L1-L32 -->
```ts
import {
  createBM25Retriever, createQueryEngine, createRouterQueryEngine,
  type ModelProvider, type RetrieverDocument,
} from "@omega/core";

/** Two sources, each with its own query engine. */
export const sources: Record<"guides" | "billing", RetrieverDocument[]> = {
  guides: [
    { id: "rotate-key", pageContent: "Rotate an API key from Settings, then Keys.", metadata: {} },
    { id: "install", pageContent: "Install the CLI and configure your workspace.", metadata: {} },
  ],
  billing: [
    { id: "refunds", metadata: {},
      pageContent: "Refunds for a double charge are issued within 14 days." },
    { id: "plan-change", metadata: {},
      pageContent: "After a plan change, the new price is charged on the next invoice." },
  ],
};

/** One entry per source: a name, a description the selector reads, and the source's own engine. */
export function createEngines(model: ModelProvider) {
  const engine = (docs: RetrieverDocument[]) =>
    createQueryEngine({ retriever: createBM25Retriever(docs, { k: 1 }), model });
  return [
    { name: "guides", // (1)
      description: "Setup guides: install, configure, API key rotation.",
      engine: engine(sources.guides) },
    { name: "billing",
      description: "Billing: invoices, refunds, charges and plan prices.",
      engine: engine(sources.billing) },
  ];
}
```

### Choose one engine per question

The default selector, `"single"`, makes one model call that lists the engines and asks for one. The chosen engine answers and its response comes back as the engine returned it, plus `metadata`. With `fallback` (1), a question that matches no engine goes to that engine instead of failing.

<!-- include: examples/docs/how-to/retrieval/router-query-engine.ts#L34-L39 -->
```ts
/** Ask the model for one engine per question; `guides` answers when it picks none. */
export function routeToOne(model: ModelProvider) {
  return createRouterQueryEngine({
    engines: createEngines(model), model, fallback: "guides", // (1)
  });
}
```

### Or choose several

`selector: "multi"` lets the model pick up to `maxSelections` engines, all of them by default. Each chosen engine runs once, concurrently, and one synthesis call combines the answers (1). When the model picks a single engine, that engine's answer comes back with no synthesis call.

<!-- include: examples/docs/how-to/retrieval/router-query-engine.ts#L41-L46 -->
```ts
/** Ask the model for up to both engines, and combine their answers in one cited answer. */
export function routeToSeveral(model: ModelProvider) {
  return createRouterQueryEngine({
    engines: createEngines(model), selector: "multi", model, // (1)
  });
}
```

### Read the selection

`metadata.selected` lists the chosen engines, best first, with the selector's reason or score (2). `metadata.fallback` is true when the fallback engine answered.

<!-- include: examples/docs/how-to/retrieval/router-query-engine.ts#L48-L59 -->
```ts
/** Print which engine, or engines, answered each question, and the answer. */
export async function main(model: ModelProvider) {
  const one = await routeToOne(model).query("How do I rotate my API key?");
  const several = await routeToSeveral(model).query(
    "How do I rotate my API key, and when are refunds for a double charge issued?",
  );
  for (const [label, result] of [["one", one], ["several", several]] as const) {
    const names = result.metadata.selected.map((choice) => choice.name).join(", "); // (2)
    console.log(`${label}: ${names} -> ${result.answer}`);
  }
  return { one, several };
}
```

With several engines:

- `[n]` in the answer cites `metadata.selected[n - 1]`, not `sources[n - 1]`.
- `sources` holds every chosen engine's sources, in selection order.
- `sourceIds` and `citedDocuments` come from the cited engines; `citedDocuments` is shifted to index `sources`.
- `calls` and `usage` cover the engines and the synthesis, not the selector's model call.
<!-- /steps -->

<details><summary>Source</summary>

`createRouterQueryEngine` is in `packages/core/src/router-query-engine.ts`, with its cases in `packages/core/src/router-query-engine.test.ts`. The choice reuses `createRouterRetriever` from `packages/core/src/query-router.ts`.

</details>

## Coming from LlamaIndex

```text
RouterQueryEngine                              createRouterQueryEngine
LLMSingleSelector, LLMMultiSelector            selector: "single", selector: "multi"
QueryEngineTool.from_defaults(engine, ...)     an entry of engines: { name, description, engine }
summarizer                                     summarizer: { mode, maxInputTokens, maxCalls, tokenizer }
response.metadata["selector_result"]           response.metadata.selected
```

The model replies with engine names, not 1-based indices, so an index out of range is an unknown name. There is no built-in function-calling selector; pass a selector object for one.

## Limits

- 1 to 32 engines. Names are unique, 1 to 64 characters from letters, digits and `_ . : -`. Descriptions are 1 to 1000 characters.
- Questions are at most 100000 characters.
- Unknown and repeated names in a reply are dropped, and the rest are capped at `maxSelections`.
- A router has `query` and `route`, with no `streamQuery` or `retrieve`.

## Check that it works

From the repository root, run the example with the test's function model. This prints the engines that answered each question without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/router-query-engine.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/router-query-engine.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/router-query-engine.test.ts --example -->
```text
one: guides -> Rotate the key under Settings, then Keys. [1]
several: guides, billing -> Rotate the key under Settings, then Keys [1]. A refund is paid within 14 days [2].
```

To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

Every error is a `RouterQueryEngineError` with a `code` and a fixed message that holds no question, engine name, description or model text.

- **`invalid_option`:** thrown at construction. The message names the option; check the limits above, that `model` is set for a `"single"` or `"multi"` selector or more than one selection, and that `fallback` names an engine.
- **`invalid_question`:** the question is blank, not text, or over the limit. No model call is made.
- **`no_route`:** the selector chose no known engine and no `fallback` is set.
- **`selector_failed`:** the model call failed or its reply is not the JSON `{"routes": [...]}`, and no `fallback` is set.
- **`invalid_response`:** a chosen engine returned something other than a query engine response.
- **`summarize_failed`:** the synthesis that combines several answers failed or ran past `summarizer.maxCalls`.
- **`aborted`:** a `signal` aborted the query, including one an engine ignored. An abort does not use the fallback.
- **An engine's own error:** it is rethrown untouched. In multi mode the first failure aborts the other engines.

## Related

<!-- cards -->
- [Route questions to the right source](route-questions-to-the-right-source.md): the same choice over retrievers, returning documents.
- [Answer from retrieved documents](answer-from-retrieved-documents.md): one query engine with citations.
- [Answer questions across sources](answer-questions-across-sources.md): break a question into sub-questions, one per source.
<!-- /cards -->

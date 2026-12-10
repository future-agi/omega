# Route questions to the right source
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/query-router.ts applies-to=sdk -->

Send each question to the retriever that can answer it: product docs, support tickets or billing records. Use it when querying every source would waste calls or bury the right answer.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have one retriever per source. Any object with `invoke(query)` works: `createBM25Retriever`, `asRetriever` over a vector store, or the hybrid retriever from [Combine keyword and vector search](hybrid-search.md).
- To route by meaning, have an embedder with `embedBatch` and `dimensions`, such as `createVertexEmbedder` ([Embeddings](../../memory/embeddings.md)). To route with a model, have a model provider. The check below uses a deterministic stand-in embedder and a scripted provider from the test file, so it needs no key and no network.

Import the router from the `@omega/core` package root, as the example does.

## Steps

<!-- steps -->
### Describe each source as a route

A route is a name, a description and a retriever. The selector reads only the name and the description, so list what the source holds. Here the docs use BM25 (1) and the other two use vector search.

<!-- include: examples/docs/how-to/retrieval/query-router.ts#L1-L45 -->
```ts
import { readFileSync } from "node:fs";
import {
  asRetriever, createBM25Retriever, createServiceAccountTokenSource, createVertexEmbedder, InMemoryVectorStore,
  type BatchMemoryEmbedder, type ModelProvider, type RetrieverDocument, type ServiceAccount,
} from "@omega/core";
// The router comes from the @omega/core package root.
import {
  createRouterRetriever, embeddingSelector, llmSelector, type QueryRoute,
} from "@omega/core";

/** The embedder surface a vector store and the embedding selector read. */
export type RouterEmbedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;

/** Three sources a support assistant can search. */
export const sources: Record<"docs" | "tickets" | "billing", RetrieverDocument[]> = {
  docs: [
    { id: "rotate-key", pageContent: "Rotate an API key from Settings, then Keys.", metadata: {} },
    { id: "install", pageContent: "Install the CLI and configure your workspace.", metadata: {} },
  ],
  tickets: [
    { id: "T-981", pageContent: "Crash on upload: the app errors with a timeout after 30 seconds.", metadata: {} },
    { id: "T-990", pageContent: "Bug: the export button errors on large reports.", metadata: {} },
  ],
  billing: [
    { id: "refunds", pageContent: "Refunds for an invoice charge are issued within 14 days.", metadata: {} },
    { id: "plan-change", pageContent: "After a plan change, the new price is charged on the next invoice.", metadata: {} },
  ],
};

/** One route per source: a name, a description the selector reads, and the source's own retriever. */
export async function createRoutes(embedder: RouterEmbedder): Promise<QueryRoute[]> {
  const vector = async (docs: RetrieverDocument[]) => {
    const store = new InMemoryVectorStore({ embedder });
    await store.addDocuments(docs);
    return asRetriever(store, { k: 1 });
  };
  return [
    { name: "docs", description: "Product documentation: install, configure and setup guides, API key rotation.",
      retriever: createBM25Retriever(sources.docs, { k: 1 }) }, // (1)
    { name: "tickets", description: "Support tickets: bug reports, crash and error reports, timeouts.",
      retriever: await vector(sources.tickets) },
    { name: "billing", description: "Billing: invoices, refunds, charges and plan prices.",
      retriever: await vector(sources.billing) },
  ];
}
```

### Route by meaning

`embeddingSelector` caches each route description's vector unless the embedder marks it degraded, and embeds each question (degraded: fallback). The highest cosine similarity wins; equal scores keep route order. A question below `minScore` (1) matches no route, and the router uses the `fallback` route (2).

<!-- include: examples/docs/how-to/retrieval/query-router.ts#L47-L54 -->
```ts
/** Route by meaning: the closest route description wins. */
export function routeByMeaning(routes: QueryRoute[], embedder: RouterEmbedder) {
  return createRouterRetriever({
    routes,
    selector: embeddingSelector({ embedder, minScore: 0.3 }), // (1)
    fallback: "docs", // (2)
  });
}
```

### Or route with a model

`llmSelector` makes one model call per question, with the routes in the system message and the question as the user message. The model must reply with strict JSON, `{"routes": [{"name": "...", "reason": "..."}]}`, best first (1). Unknown names are dropped; when none is left, the reply is not that JSON, or the provider fails, the router uses the fallback. With `multi: { maxRoutes: 2 }` (2), up to two routes are queried and fused with reciprocal rank fusion, as in `createEnsembleRetriever`; a document both return appears once.

<!-- include: examples/docs/how-to/retrieval/query-router.ts#L56-L64 -->
```ts
/** Route with a model, which may pick two sources for one question. */
export function routeWithModel(routes: QueryRoute[], provider: ModelProvider) {
  return createRouterRetriever({
    routes,
    selector: llmSelector({ provider }), // (1)
    multi: { maxRoutes: 2 }, // (2)
    fallback: "docs",
  });
}
```

### Search

`invoke(question)` chooses routes and retrieves. Every document carries the route that returned it in `metadata.route`. `route(question)` returns the decision without retrieving: the chosen routes with their score or reason, and `fallback: true` when the fallback route was used.

<!-- include: examples/docs/how-to/retrieval/query-router.ts#L66-L84 -->
```ts
/** Route each question by meaning and print where it went and what came back. */
export async function main(
  embedder: RouterEmbedder,
  questions = [
    "How do I rotate my API key?",
    "The upload fails with a timeout error",
    "Why was I charged twice on my invoice?",
    "What's the weather like?",
  ],
) {
  const router = routeByMeaning(await createRoutes(embedder), embedder);
  for (const question of questions) {
    const decision = await router.route(question);
    const docs = await router.invoke(question);
    const routeNames = decision.routes.map((route) => route.name).join(", ");
    console.log(`${question} -> ${routeNames}${decision.fallback ? " (fallback)" : ""}: ${docs.map((doc) => doc.id).join(", ")}`);
  }
  return router;
}
```

`route` and `invoke` each run the selector, so this example routes every question twice to print the decision. In an application, call `invoke` and read `metadata.route`.
<!-- /steps -->

<details><summary>Source</summary>

`createRouterRetriever`, `llmSelector`, `embeddingSelector` and `QueryRouterError` are in `packages/core/src/query-router.ts`, with their cases in `packages/core/src/query-router.test.ts`. Multi-route fusion uses `createEnsembleRetriever` from `packages/core/src/bm25-retriever.ts`.

</details>

## Choose a selector

- **`embeddingSelector`** costs one embedding per question. It suits sources with distinct topics. Tune `minScore` on real questions: too low lets off-topic questions through, too high sends good ones to the fallback.
- **`llmSelector`** costs one model call per question. It handles questions that need reasoning, such as one that spans billing and tickets. Pass `model` to override the provider's default model. Pass `template` to write your own system instructions from the route list; the reply format stays the same.
- **Your own selector:** any object with `select({ query, routes, maxRoutes, signal })` that returns route choices, best first. The router drops unknown and repeated names and keeps at most `maxRoutes`.

## Limits

- 1 to 32 routes. Names are unique, 1 to 64 characters from letters, digits and `_ . : -`. Descriptions are 1 to 1000 characters.
- `multi.maxRoutes` is 1 to 32. A model reason is cut to 500 characters.
- `metadata.route` replaces any value the source set.

## Check that it works

From the repository root, run the example with the test's stand-in embedder. This prints each question's route and results without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/query-router.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/query-router.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/query-router.test.ts --example -->
```text
How do I rotate my API key? -> docs: rotate-key
The upload fails with a timeout error -> tickets: T-981
Why was I charged twice on my invoice? -> billing: refunds
What's the weather like? -> docs (fallback): install
```

The weather question matches no route, so it goes to the fallback, where BM25 still returns its best page. To run the assertions, including the model-routed cases, omit `--example` and put `--test` before the test file path.

## If something goes wrong

- **The call rejects with `QueryRouterError`:** no fallback is set, and either the selector chose no known route (`code: "no_route"`) or it threw (`code: "selector_failed"`). The message does not include the question, the model reply or the provider's error. Set `fallback`, or catch the error.
- **Questions keep going to the fallback:** for `embeddingSelector`, lower `minScore` or add the words your users use to the descriptions. For `llmSelector`, check that the model replies with only the JSON object; one ```` ```json ```` fence around it is accepted.
- **The call rejects with the abort reason:** the `signal` passed to `createRouterRetriever` or to the call was aborted. An abort does not fall back.
- **A source's own error:** a retriever that rejects rejects the call; in multi-route mode, any chosen route that rejects rejects the call.
- **`RangeError` or `TypeError` at construction:** check the limits above, that every route has a retriever with `invoke`, and that `fallback` names a route.

## Related

<!-- cards -->
- [Combine keyword and vector search](hybrid-search.md): one retriever per source that mixes BM25 and vectors.
- [Embeddings](../../memory/embeddings.md): the embedders a vector store and the embedding selector can use.
- [Answer questions over documents](../memory/answer-questions-over-documents.md): retrieval wired into an agent, with citations.
- [Route questions to the right query engine](route-questions-to-the-right-query-engine.md): the same choice over engines.
<!-- /cards -->

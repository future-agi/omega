# Jina AI embedder
<!-- page: type=integration status=ready evidence=ci vendor=jina package=@omega/core import=@omega/core -->

`createJinaEmbedder` turns text into vectors for a memory store's semantic recall. Read [Embeddings](../embeddings.md) first for the interface it implements.

## At a glance

- **Import:** `import { createJinaEmbedder } from "@omega/core"`
- **Package:** `@omega/core`
- **Key:** `JINA_API_KEY`
- **Evidence:** request shape tested in CI against a stand-in `fetch`; the live call is key-pending (not run: no key)
- **Run it:** `node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/embedders/jina.ts`

## When to use

- **Retrieval-tuned models with a query side and a document side.** A stored text goes as `task: "retrieval.passage"`, a search as `"retrieval.query"`; see [Minimal example](#minimal-example).
- **Shorter vectors by choice.** `jina-embeddings-v3` and `-v4` are Matryoshka models, so `dimensions` shorter than the default is sent as `dimensions`; see [What it sends](#what-it-sends).
- **Other tasks** such as `text-matching`, `classification` or `code.query`: set `queryTask` and `documentTask` ([Embeddings](../embeddings.md#choose-an-embedder)).

## When not to use

- **Text must stay on your machine.** Use [Ollama through the OpenAI-compatible embedder](openai-compatible.md).
- **You already use Voyage or Cohere.** [Voyage](voyage.md) has the same query and document split without a second vendor: [Choose an embedder](../embeddings.md#choose-an-embedder).

## Set up

Create a key in your Jina AI dashboard and export it: `export JINA_API_KEY="<your Jina AI key>"`. No other setup.

## Minimal example

<!-- include: examples/docs/memory/embedders/jina.ts#L1-L34 -->
```ts
/// <reference lib="dom.iterable" />
import { createJinaEmbedder } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";
import { conceptVector } from "../embeddings/embeddings-stand-in.ts";
import { describeCall, standInFetch } from "./stand-in.ts";

export async function main(live = false) {
  const standIn = standInFetch((url, body) => ({ data: (body.input as string[]).map((text, index) => ({ index, embedding: conceptVector(text, 1024) })) })); // (1)
  const embedder = createJinaEmbedder({
    apiKey: live ? (process.env.JINA_API_KEY ?? "placeholder-key") : "placeholder-key",
    model: "jina-embeddings-v3",
    ...(live ? {} : { fetch: standIn.fetch }) // (2)
  });
  const store = new InMemoryMemoryStore({ embedder });

  const acme = { scope: "org" as const, orgId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, content: "Quarterly revenue was 2.3M USD, up 15%." });
  await store.put({ ...acme, content: "Customer churn dropped to 4.2% in Q3." });
  await store.put({ ...acme, content: "The office moves to a new floor in May." });

  const results = await store.search({
    text: "How is the business performing?",
    scopes: ["org"],
    orgId: "acme",
    retrieval: { mode: "hybrid" },
    limit: 2
  });
  console.log(embedder.id);
  for (const result of results) console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  for (const call of standIn.calls.slice(0, 2)) console.log(describeCall(call));
  return { embedderId: embedder.id, results, calls: standIn.calls };
}

if (process.argv[1] === import.meta.filename) await main(process.argv.includes("--live"));
```

<!-- annotations -->
1. Stand-in answering like Jina AI's API: `data[].embedding` matched by `index`.
2. `fetch` is replaced here so no key or network is needed. Drop it (or run with `--live`) to call Jina AI.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/embedders/jina.ts -->
```text
jina-embedder:jina-embeddings-v3@1024
121.10  Quarterly revenue was 2.3M USD, up 15%.
121.10  Customer churn dropped to 4.2% in Q3.
POST https://api.jina.ai/v1/embeddings
  auth Bearer, 1 texts, fields {"model":"jina-embeddings-v3","task":"retrieval.query","embedding_type":"float"}
POST https://api.jina.ai/v1/embeddings
  auth Bearer, 3 texts, fields {"model":"jina-embeddings-v3","task":"retrieval.passage","embedding_type":"float"}
```

The scores come from the stand-in's vectors, not from the vendor's model; what the run shows is the id the store keys vectors by and the request each side of retrieval sends (the URL, the auth scheme, not the credential). The ranking is asserted, with those requests, by `examples/docs/memory/embedders/jina-mistral.test.ts`.

> [!CAUTION]
> With a real key (`--live`) the example sends your text to the vendor and bills your account.

## What it sends

| | |
| --- | --- |
| URL | `POST https://api.jina.ai/v1/embeddings` (`baseUrl` to change) |
| Auth | `Authorization: Bearer $JINA_API_KEY` |
| Body | `model`, `input` (a list), `task`, `embedding_type: "float"`, `dimensions` (only to shorten the length) |
| Tasks | v3: `retrieval.query`, `retrieval.passage`, `separation`, `classification`, `text-matching`; v4: `retrieval.query`, `retrieval.passage`, `text-matching`, `code.query`, `code.passage`; `jina-embeddings-v2-*` takes none |
| Batching | 128 texts per request by default (`maxBatch`, at most 2,048) |
| Length | 1,024 for `jina-embeddings-v3`, 2,048 for `-v4`, 768 for `-v2-base-en`; otherwise pass `dimensions` |
| Failure | A failed request gives lexical vectors of the same length marked `degraded`; `onFallback` says why |

## Options

Every option, with its default, is a doc comment on the options type in `packages/core/src/jina-embedder.ts`. The ones every HTTP embedder shares (`model`, `baseUrl`, `dimensions`, `maxBatch`, `timeoutMs`, `fetch`, `onFallback`) work as on the other embedders in [Embeddings](../embeddings.md#options).

## Tested how

- **Keyless:** `packages/core/src/jina-embedder.test.ts` runs the embedder against a fake `fetch` and checks the URL, the auth header, the body, batching, `dimensions`, the options refused when it is built and the error paths.
- **Live:** not run. **Key-pending: no key was available.**

## Limits

> [!WARNING]
> **Limits.**
> - A failed request does not fail the search: those texts get lexical vectors of the same length, marked `degraded`. The reason given to `onFallback` holds an HTTP status only, not the response.
> - An empty text is not sent; it gets the zero vector.
> - A vector of another length than the embedder's counts as a failed request, so a store holds one length only.
> - The call is key-pending: no key was available, so only the request shape is tested, not the vendor's real answers.
> - A task the chosen model does not take, or one that Jina does not list, is refused when the embedder is built.
> - `embedding_type` is `float` on every request; there is no option for another type.
> - A `dimensions` longer than a known model's default is refused when the embedder is built; Matryoshka models only shorten.
> - Late chunking (`late_chunking`) is not offered: it makes a vector depend on the texts sent with it, and vectors are cached by text.

<details><summary>Source</summary>

The embedder: `packages/core/src/jina-embedder.ts`. The vendor's documentation the URL, auth and fields follow: https://jina.ai/embeddings/ and https://api.jina.ai/redoc. The endpoint, fields, task lists, lengths and batch cap have not yet been re-checked against these pages or a live call.

</details>

## Related

- [Embeddings](../embeddings.md): the interface, batching, degraded vectors.
- [Choose an embedder](../embeddings.md#choose-an-embedder).
- [Memory stores](../stores.md): where the vectors are kept.

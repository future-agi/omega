# Embed locally with Ollama
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/ollama-embedder.ts applies-to=sdk -->

Turn text into vectors on your own machine with an Ollama embedding model, so retrieval needs no key for a remote service. Use it beside [Use a local model](../models/use-a-local-model.md) to run chat and embeddings on one Ollama server.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have Ollama running and pull an embedding model: `ollama pull nomic-embed-text`.

The check below uses a stand-in `fetch`, so it needs no server and no network.

## Steps

<!-- steps -->
### Build the embedder

`createOllamaEmbedder` calls Ollama's native `/api/embed` route. The model name sets the vector length when Ollama knows it (1). For `nomic-embed-text` it also adds the `search_document: ` and `search_query: ` prefixes that model expects, and keeps the two kinds apart in its cache.

<!-- include: examples/docs/how-to/retrieval/ollama-embedder.ts#L10-L19 -->
```ts
/** An embedder for a model pulled with `ollama pull nomic-embed-text`. */
export function localEmbedder(fetchImpl?: typeof fetch) {
  return createOllamaEmbedder({
    model: "nomic-embed-text", // (1) 768 numbers per text; adds the search_document / search_query prefixes
    baseUrl: "http://localhost:11434", // (2) the default; point it at another machine to share a GPU
    keepAlive: "10m", // (3) keep the model loaded between calls
    onFallback: (reason) => console.warn(reason), // (4) a failed call degrades to a keyword-style vector and says why
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
}
```

### Index and search

Hand the embedder to a vector store. Every call goes to the Ollama server named by `baseUrl` (2). `keepAlive` (3) keeps the model loaded between calls, and `onFallback` (4) receives the reason when a call fails.

<!-- include: examples/docs/how-to/retrieval/ollama-embedder.ts#L21-L28 -->
```ts
/** Index the corpus and search it, all on the local server. */
export async function main(fetchImpl?: typeof fetch) {
  const store = new InMemoryVectorStore({ embedder: localEmbedder(fetchImpl) });
  await store.addDocuments(corpus);
  const found = await store.similaritySearch("How do I get my money back?", 1);
  console.log(found.map((doc) => doc.id).join(", "));
  return found;
}
```
<!-- /steps -->

## Models and prefixes

| Model | Vector length | Default prefixes |
| --- | --- | --- |
| `nomic-embed-text` | 768 | `search_document: `, `search_query: ` |
| `mxbai-embed-large` | 1024 | none |
| `all-minilm` | 384 | none |
| `snowflake-arctic-embed` | 1024 | none |
| `bge-m3` | 1024 | none |

A name with or without `:latest` matches. For any other model, set `dimensions` to the length it returns; the embedder refuses to build without it. Set `documentPrefix` and `queryPrefix` (at most 256 characters each) for a model that wants them; an empty string turns a default off and makes the embedder symmetric.

## Options

- `baseUrl`: the server root, `http://localhost:11434` by default. It must be an http or https URL with no credentials, query or fragment.
- `apiKey`: sent only as `Authorization: Bearer <key>`, for ollama.com or a proxy. A local server needs none. A key with a space, line break or other character outside visible ASCII is refused when you build the embedder.
- `truncate`: sent only when `false`, so an input longer than the model's context fails instead of being cut.
- `keepAlive` and `numCtx`: sent as `keep_alive` and `options.num_ctx` when set.
- `dimensions` and `sendDimensions`: a `dimensions` below the model's length is sent to Ollama unless `sendDimensions` is `false`.
- `maxBatch` (1 to 512, default 64) and `timeoutMs` (default 60000, since a local model can load slowly).

A value that only `Object.prototype` holds is ignored. A wrong type throws when you build the embedder, and the message names the option, not its value. A switch such as `truncate` or `sendDimensions` takes `true` or `false` only.

## Check that it works

From the repository root, run the example with the test's stand-in `fetch`:

<!-- verified-by: examples/docs/how-to/retrieval/ollama-embedder.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/ollama-embedder.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/ollama-embedder.test.ts --example -->
```text
refunds
```

The question does not say "refund", but the stand-in places "money" beside it, so the refunds page is found. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

- **A fallback reason like `ollama embed failed: 404 http_error`:** the model is not pulled on that server. Run `ollama pull <model>`. A failed call returns a keyword-style vector of the same length, marked degraded, and the next call tries Ollama again.
- **`ollama embed failed: network_error`:** the request did not reach the server, or the connection failed or timed out. Check that Ollama is running at `baseUrl`.
- **`ollama embed failed: wrong_count` or `bad_response`:** the server answered with a different number of vectors than texts, or with something that is not a list of numbers.
- **`RangeError` at construction naming `dimensions`:** the model is not in the table; set `dimensions`.
- **Errors carry the status and code only.** They carry no response body, texts, prefixes or key, so they are safe to log.

## Related

<!-- cards -->
- [Use a local model](../models/use-a-local-model.md): run the chat model on the same Ollama server.
- [Embeddings](../../memory/embeddings.md): the embedders a vector store can use.
- [Improve recall with query transforms](improve-recall-with-query-transforms.md): reshape the question before you search.
<!-- /cards -->

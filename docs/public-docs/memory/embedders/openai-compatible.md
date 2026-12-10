# OpenAI-compatible embedder
<!-- page: type=integration status=ready evidence=ci vendor=openai package=@omega/core import=@omega/core -->

`createOpenAIEmbedder` calls any server that speaks OpenAI's embeddings API. Read [Embeddings](../embeddings.md) first for the interface it implements.

## At a glance

- **Import:** `import { createOpenAIEmbedder } from "@omega/core"`
- **Package:** `@omega/core`
- **Key:** `OPENAI_API_KEY` for OpenAI; none for local servers
- **Evidence:** tested in CI against stand-in servers; the live call to the managed service is key-pending unless noted below

## When to use

- **OpenAI itself**, or a gateway that mirrors its embeddings API; see [Example](#minimal-example).
- **Local, offline recall** on Ollama, LM Studio, vLLM or a Hugging Face text-embeddings-inference server, with no key and no bill: [Real servers it was run against](#real-servers-it-was-run-against).
- **One embedder for many servers:** change `baseUrl` and `model` only ([Choose an embedder](../embeddings.md#choose-an-embedder)).

## When not to use

- **Azure OpenAI.** Its URL and key header differ: use [`createAzureOpenAIEmbedder`](../../integrations/models/azure-openai.md#embeddings).
- **You need separate record and search embeddings.** This embedder sends the same vector for both; use [Voyage](voyage.md) or [Nomic](nomic.md).

## Set up

For OpenAI, export `OPENAI_API_KEY`. For a local server, start it (`ollama pull nomic-embed-text`, or a text-embeddings-inference container) and pass its `/v1` URL as `baseUrl`.

## Minimal example

`createOpenAIEmbedder` calls any server that speaks OpenAI's embeddings API: OpenAI itself, Ollama, LM Studio, vLLM and most gateways. This one embeds on a local Ollama server, which takes no key:

<!-- include: examples/docs/memory/embeddings/openai.ts#L2-L28 -->
```ts
import { createOpenAIEmbedder } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";

export async function main(baseUrl = "http://localhost:11434/v1") {
  const embedder = createOpenAIEmbedder({
    baseUrl, // (1)
    model: "nomic-embed-text", // (2)
    onFallback: (reason) => console.warn(`Embeddings failed, using lexical vectors: ${reason}`) // (3)
  });
  const store = new InMemoryMemoryStore({ embedder }); // (4)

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
  for (const result of results) console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  return { embedderId: embedder.id, results };
}

```

<!-- annotations -->
1. Ollama's OpenAI-compatible API. For OpenAI itself, leave `baseUrl` out and pass `apiKey`.
2. Ollama's name for the model. Its length, 768, is known, so `dimensions` can be left out.
3. A failed request does not fail the search: that batch gets lexical vectors of the same length, and this callback says why.
4. The store embeds the records and the question when it searches.

The test runs the example against a stand-in for Ollama on 127.0.0.1 and checks:

| What | Expected |
| --- | --- |
| Each request | `/v1/embeddings`, the model's name, no `authorization` header |
| Batching | The three records in one request, the question in another |
| Ranking | Follows the returned vectors |
| A server that cannot be reached | Lexical vectors of 768 numbers, marked `degraded`; `onFallback` hears why |

[Run it on a local model](../embeddings.md#run-it-on-a-local-model) shows it against a real Ollama.

For OpenAI, `createOpenAIEmbedder({ apiKey: process.env.OPENAI_API_KEY })` embeds with `text-embedding-3-small` at `https://api.openai.com/v1`, and bills that account. For Azure OpenAI, use [`createAzureOpenAIEmbedder`](../embeddings.md#the-azure-openai-embedder): its URL and key header differ.

- **Vectors have the model's length.** `openAIEmbeddingDimensions(model)` knows OpenAI's `text-embedding-3-small` (1,536), `text-embedding-3-large` (3,072) and `text-embedding-ada-002` (1,536), Gemini's `gemini-embedding-001` (3,072), and `nomic-embed-text` (768), `mxbai-embed-large` (1,024) and `all-minilm` (384) as Ollama and LM Studio name them, `bge-m3` (1,024) on Ollama, `mistral-embed` (1,024) at `https://api.mistral.ai/v1`, and the Hugging Face names `BAAI/bge-small-en-v1.5` (384), `BAAI/bge-base-en-v1.5` (768) and `sentence-transformers/all-MiniLM-L6-v2` (384) that text-embeddings-inference serves; a `:tag` such as `:latest` is ignored. Any other model needs `dimensions`, or building the embedder throws. A returned vector of another length counts as a failed request, so a store does not hold two lengths.
- **The `id` is `openai-embedder:<model>@<length>`.** It names neither the server nor the key, so two servers that serve the same model under the same name share an id.
- **The same text gives the same vector as a record and as a query.** The document-or-query hint a store passes is ignored.
- **An empty text gets the zero vector** without being sent or reported as a failure.

Every option is in [`OpenAIEmbedderOptions`](../embeddings.md#openaiembedderoptions).

<details><summary>Source</summary>

The embedder: `packages/core/src/openai-embedder.ts:133-214`. The known lengths: `packages/core/src/openai-embedder.ts:34-63`. When `dimensions` is sent: `packages/core/src/openai-embedder.ts:167`. The request: `packages/core/src/openai-embedder.ts:174-203`. The fallback loop it shares with the other HTTP embedders: an empty text `packages/core/src/fail-soft-embedder.ts:115-116`, a failed request `packages/core/src/fail-soft-embedder.ts:128-134`, the length check `packages/core/src/fail-soft-embedder.ts:86-100`. Asserted by `packages/core/src/openai-embedder.test.ts:1-207`.

</details>

## Real servers it was run against

The live test `packages/core/src/openai-embedder-local-servers.live.test.ts` runs this embedder against a Hugging Face text-embeddings-inference (TEI) CPU container (`BAAI/bge-small-en-v1.5`, 384). It returns real vectors of the table's length that rank a related record above an unrelated one, and embeds 40 distinct texts in batches without degrading any. Ollama (`all-minilm` 384, `nomic-embed-text` 768) is covered by `packages/core/src/openai-compatible-local.live.test.ts`. A server that is not reachable skips its block by name.

**TEI takes at most 32 inputs per request by default** (HTTP 413, `batch size 40 > maximum allowed batch size 32`). The embedder's default `maxBatch` is 64, so against TEI set `maxBatch: 32`, or start TEI with a larger `--max-client-batch-size`. Without it, every text in an oversized batch falls back to a degraded lexical vector.

```text title="Recorded 2026-10-08, TEI cpu-1.8; not run by CI"
[live] TEI BAAI/bge-small-en-v1.5: id=openai-embedder:BAAI/bge-small-en-v1.5@384 dims=384 cos(related)=0.563 cos(unrelated)=0.478
 ✓ createOpenAIEmbedder against TEI BAAI/bge-small-en-v1.5 > returns real vectors of the table's length that rank by meaning
 ✓ createOpenAIEmbedder against TEI BAAI/bge-small-en-v1.5 > embeds more than TEI's 32-input limit across batches without degrading any vector
```

<!-- verified-by: packages/core/src/openai-embedder-local-servers.live.test.ts -->
```text title="Not run by CI: needs the servers"
docker run -d --name omega-tei --memory 2g -p 127.0.0.1:18091:80 \
  ghcr.io/huggingface/text-embeddings-inference:cpu-1.8 --model-id BAAI/bge-small-en-v1.5
pnpm --filter ./packages/core exec vitest run src/openai-embedder-local-servers.live.test.ts
```

Ollama's own run, with its ranking and the CLI, is [Run it on a local model](../embeddings.md#run-it-on-a-local-model).

## Options

Every option is a doc comment on the options type; the shared ones are in [Embeddings](../embeddings.md#options).

## Limits

> [!WARNING]
> **Limits.**
> - A failed request does not stop the search: those texts get lexical vectors of the same length, marked `degraded`.
> - An empty text gets the zero vector without being sent.
> - A vector of another length than the embedder's counts as a failed request, so a store does not hold two lengths.
> - CI runs against stand-in servers, so a change in the vendor's API is not caught by these tests.

## Related

- [Embeddings](../embeddings.md): the interface, batching, degraded vectors.
- [Choose an embedder](../embeddings.md#choose-an-embedder).

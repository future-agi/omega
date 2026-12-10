# Generate a RAG eval dataset
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp2/generate-a-rag-eval-dataset/generate-dataset.test.ts applies-to=sdk -->

Turn your document chunks into evaluation rows: a question, the chunks that answer it and a reference answer. A model writes the questions, a critique step drops weak ones, and the rows plug into the RAG metrics.

## When to use

- **You have chunks but no test questions** and want a set to tune retrieval against ([Steps](#steps)).
- **You need rows for `evaluateContextRecall`** that carry a reference answer ([Score one example](#score-one-example)).
- **You evaluate a retriever** and want the query, corpus and relevant-docs maps ([Make retrieval pairs](#make-retrieval-pairs)).

## When not to use

- **You already have real user questions.** Use those; generated questions are a starting set.
- **You only want questions stored on each document.** `questionsAnsweredExtractor` writes them into metadata ([Enrich documents with metadata](../retrieval/enrich-documents-with-metadata.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A writer model behind a `ModelProvider`. The page's check uses a scripted provider, so it needs no key and no network.
- Your chunks as `Doc` values. Only the text is sent to the model.

## Steps

<!-- steps -->
### Generate the rows

`generateSyntheticQaDataset` makes one call per chunk and question type. It then critiques each question (1) and writes a reference answer from the chunk. Each row has the question, the chunk texts and ids, the answer and the critique score.

<!-- include: examples/docs/how-to/production/hp2/generate-a-rag-eval-dataset/generate-dataset.ts#L34-L40 -->
```ts
  const dataset = await generateSyntheticQaDataset(CHUNKS, { // (1)
    model: scriptedModel(WRITER_REPLIES),
    questionTypes: ["simple"],
    questionsPerChunk: 1,
    concurrency: 1,
    minCritiqueScore: 3
  });
```

<!-- annotations -->
1. The third chunk's question scores 2, below `minCritiqueScore`, so it is dropped before any answer call.

### Make retrieval pairs

`syntheticQaToRetrievalPairs` returns `queries`, `corpus` and `relevantDocs` (1). `syntheticQaToJsonl` writes one line per row for storage.

<!-- include: examples/docs/how-to/production/hp2/generate-a-rag-eval-dataset/generate-dataset.ts#L41-L42 -->
```ts
  const pairs = syntheticQaToRetrievalPairs(dataset.examples); // (1)
  const jsonl = syntheticQaToJsonl(dataset.examples);
```

<!-- annotations -->
1. Example id to question, chunk id to chunk text, and example id to the chunk ids that answer it.

### Score one example

A row's `referenceAnswer` and `contexts` are the inputs `evaluateContextRecall` takes (1). In a real run, pass the contexts your retriever returned for `question`.

<!-- include: examples/docs/how-to/production/hp2/generate-a-rag-eval-dataset/generate-dataset.ts#L43-L51 -->
```ts
  const [example] = dataset.examples;
  const recall = await evaluateContextRecall({ // (1)
    reference: example!.referenceAnswer!,
    contexts: example!.contexts,
    provider: scriptedModel([
      '{"statements":["Refunds are issued within 14 days"]}',
      '{"verdicts":[{"statement":0,"attributed":true,"context":0}]}'
    ])
  });
```

<!-- annotations -->
1. Here the contexts are the row's own chunk, so recall is 1. See [Evaluate retrieval-augmented answers](evaluate-retrieval-augmented-answers.md).
<!-- /steps -->

<details><summary>Source</summary>

The generator, the critique step and the reshaping helpers are in `packages/core/src/synthetic-qa-dataset.ts`.

</details>

## Check that it works

CI runs the example with scripted replies and checks the rows, the drop and the recall score:

<!-- verified-by: examples/docs/how-to/production/hp2/generate-a-rag-eval-dataset/generate-dataset.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/generate-a-rag-eval-dataset/generate-dataset.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/generate-a-rag-eval-dataset/generate-dataset.ts -->
```text
2 examples, 1 dropped by critique, 8 calls
2 queries over 2 chunks
recall 1.00
```

This checks the plumbing. A live writer model's questions vary with its model, so read a sample of the rows before you trust a set.

## Options

`generateSyntheticQaDataset(chunks, options)` takes `model` and these settings:

- **`modelId`**: the model id in each request. Defaults to the provider's id.
- **`questionsPerChunk`**: 1 to 10 (default 2).
- **`questionTypes`**: any of `simple`, `reasoning` and `multi_context` (default all three). Slot `k` of chunk `i` gets `questionTypes[(i * questionsPerChunk + k + seed) % questionTypes.length]`; no random source is used.
- **`seed`**: shifts which type each slot gets (default 0).
- **`critique`, `minCritiqueScore`**: score each question 1 to 5 and drop those below the minimum (defaults true and 3).
- **`includeReferenceAnswer`**: write an answer from the contexts (default true).
- **`dedupe`**: drop later repeats, ignoring case and spacing (default true).
- **`maxChunks`, `maxChunkChars`**: more than `maxChunks` chunks (default 1000) is `too_large` with nothing sent; longer text (default 8000) is cut in the prompt and counted in `stats.truncatedChunks`.
- **`concurrency`, `maxCalls`, `maxReplyChars`**: calls in flight (default 2), most calls (default 2000), longest reply parsed (default 32768).
- **`failFast`**: reject with the first error instead of recording it in `failures` (default false).
- **`signal`**: cancels the run; it rejects with the signal's reason.

A `multi_context` question pairs a chunk with the next chunk whose `metadata.source` is the same, else the next chunk. With one chunk it becomes `simple`.

## Limits

> [!WARNING]
> **Limits.**
> - The rows are only as good as the writer model; the critique step is that model's own opinion.
> - Only the chunk text is sent to the model. Metadata is read only for `source` and is not sent.

## If something goes wrong

Every `SyntheticQaError` and recorded failure carries a `code`, a `stage` and a chunk `index`, and no chunk text, question, answer or model reply. A thrown `SyntheticQaError` also has `calls`; without `failFast`, a step that fails is listed in `failures`.

- **`TypeError`:** `critique`, `includeReferenceAnswer`, `dedupe` or `failFast` is not `true` or `false`. The message names the option, not the value.
- **`invalid_option`:** a setting is out of range, or the model is not a provider.
- **`invalid_input`:** a chunk has no text, or `chunks` is not a plain array.
- **`too_large`:** more chunks than `maxChunks`.
- **`model_failed`:** the provider threw. See [Model provider errors](../../help/troubleshooting/model-provider-errors.md).
- **`invalid_output`:** the reply was not the JSON asked for, or was longer than `maxReplyChars`. Use a model that follows JSON instructions.
- **`max_calls`:** raise `maxCalls`. Rows finished before the limit are still returned.

## Related

<!-- cards -->
- [Evaluate retrieval-augmented answers](evaluate-retrieval-augmented-answers.md): score answers and contexts with the metrics.
- [Enrich documents with metadata](../retrieval/enrich-documents-with-metadata.md): write questions into each document's metadata.
<!-- /cards -->

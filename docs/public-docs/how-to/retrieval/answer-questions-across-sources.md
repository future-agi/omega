# Answer questions across sources
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/sub-question-engine.ts applies-to=sdk -->

Answer a question that compares or combines several sources, such as "How did Q3 revenue in the 2025 report compare with the 2024 guidance?". A sub-question engine splits the question into one sub-question per named source. It answers each one from that source's documents, then combines the answers into one answer. The answer's citations lead back to the documents behind it.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have one retriever per source. Each should return documents with an `id`, such as the BM25 retrievers below or a vector store retriever from [Use any memory backend as a vector store](any-memory-backend-as-a-vector-store.md).
- Have a model provider. The check below uses a function model from `@omega/core/testing`, so it needs no key and no network.
- Read [Answer from retrieved documents](answer-from-retrieved-documents.md): each answer here is a `synthesizeResponse` call with citations.


## Steps

<!-- steps -->
### Name the sources and ask

Give each source a unique `name` and a `description` (1). The planner sees both and must use a name exactly as written. The other options:

- `maxSubQuestions` (2) caps how many sub-questions are kept from the plan.
- `concurrency` (3) sets how many sub-questions are retrieved and answered at once.
- `synthesis` (4) sets the `synthesizeResponse` mode and the token budget of each answer call.
- `maxCalls` (5) caps every model call in one `ask`: planning, each sub-answer and the final answer.

<!-- include: examples/docs/how-to/retrieval/sub-question-engine.ts#L17-L30 -->
```ts
/** One engine over two named sources; the planner routes each sub-question by name. */
export function createEngine(model: ModelProvider) {
  return createSubQuestionEngine({
    sources: [
      { name: "report-2025", description: "The 2025 annual report: results", retriever: createBM25Retriever(report2025, { k: 1 }) }, // (1)
      { name: "guidance-2024", description: "The 2024 guidance letter: targets", retriever: createBM25Retriever(guidance2024, { k: 1 }) },
    ],
    model,
    maxSubQuestions: 4, // (2) the most sub-questions kept from the plan
    concurrency: 2, // (3) sub-questions answered at once
    synthesis: { mode: "compact", maxInputTokens: 2_000 }, // (4) each synthesis call's prompt budget
    maxCalls: 8, // (5) planning, every sub-answer and the final answer together
  });
}
```

### Read the result

`ask(question)` makes one planning call. The model replies with a JSON array of `{ "source", "question" }`. The engine drops sub-questions that name an unknown source, repeat an earlier one, or come after `maxSubQuestions`, and counts each in `dropped`. Each kept sub-question is answered from its own source with citations. A final call then answers the question from the numbered sub-answers.

<!-- include: examples/docs/how-to/retrieval/sub-question-engine.ts#L32-L39 -->
```ts
/** Ask one comparison question and print the sub-answers and the cited documents. */
export async function main(model: ModelProvider, question = "How did Q3 revenue in the 2025 report compare with the 2024 guidance?") {
  const result = await createEngine(model).ask(question);
  for (const item of result.subQuestions) console.log(`${item.source}: ${item.question} -> ${item.answer}`);
  console.log(`answer: ${result.answer}`);
  console.log(`sources: ${result.sourceIds.join(", ")} (calls: ${result.calls})`);
  return result;
}
```

The final `answer` cites sub-questions: `[2]` means `subQuestions[1]`. `citedSubQuestions` lists the cited numbers. `sourceIds` holds the document ids that those cited sub-answers cited, in order of first citation. Each entry of `subQuestions` has its `source`, `question`, `answer` and `sourceIds`; its own `[n]` citations refer to that source's documents. `calls` counts every model call, and `usage` sums each usage field the calls reported.
<!-- /steps -->

<details><summary>Source</summary>

`createSubQuestionEngine`, `SubQuestionEngineError`, the planning prompt (`SUB_QUESTION_ENGINE_PROMPT`) and the limits (`SUB_QUESTION_ENGINE_LIMITS`) are in `packages/core/src/sub-question-engine.ts`, with their cases in `packages/core/src/sub-question-engine.test.ts`. `createBM25Retriever` is in `packages/core/src/bm25-retriever.ts`.

</details>

## How each step runs

- **Planning:** one call. The reply may be wrapped in a code fence. It must be a JSON array of records with exactly a non-empty string `source` and `question`, and at most 32,768 characters long.
- **Sub-answers:** each sub-question is sent to its source's retriever, and the documents go to `synthesizeResponse` with `citations: true`. A source that returns no documents gives an empty answer and makes no call.
- **Final answer:** the sub-answers are numbered, without their own citation numbers, and passed to `synthesizeResponse` with the question. The final citations are mapped to sub-questions, then to their documents.
- **Budget:** `maxCalls` (default 32) is shared by all three steps. The call that would exceed it is not made.
- **Cancellation:** `signal` in the options, or in `ask(question, { signal })`, cancels the run. No call starts after it aborts, and `ask` rejects with its reason. When one sub-question fails, the others in flight are cancelled.

## Check that it works

From the repository root, run the example with the test's stand-in model. This prints the results without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/sub-question-engine.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/sub-question-engine.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/sub-question-engine.test.ts --example -->
```text
report-2025: What was Q3 revenue in 2025? -> 12.4 million dollars [1].
guidance-2024: What was the guidance for Q3 revenue in 2025? -> 11 million dollars [1].
answer: Q3 revenue was 12.4 million dollars [1], above the 11 million guidance [2].
sources: report-q3-revenue, guidance-q3-revenue (calls: 4)
```

The stand-in's final answer cites both sub-answers, so `sourceIds` names one page from each source. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

Every failure is a `SubQuestionEngineError` with a `code`. Its message does not contain question, document, plan or answer text.

- **`invalid_plan`:** the planning reply was not a JSON array of `{ source, question }` string records, or was too long. Use a model that follows JSON instructions well.
- **`no_sub_questions`:** every planned sub-question named an unknown source. Make each source's `description` say what it holds, and check that the names are distinct.
- **`retrieval_failed`:** a retriever threw, or returned something that is not documents. `subQuestion` gives the sub-question's number, and the retriever's error is the `cause`.
- **`synthesis_failed`:** a sub-answer or the final answer failed in `synthesizeResponse`. The `ResponseSynthesisError` is the `cause`; its `code`, such as `budget_too_small`, says why. `subQuestion` is set for a sub-answer.
- **`max_calls_exceeded`:** the run needed more calls than `maxCalls`. Raise it, lower `maxSubQuestions`, or raise `synthesis.maxInputTokens` so each answer needs fewer calls.
- **`model_failed`, `model_declined` or `invalid_response`:** the planning call failed, was declined by the provider, or returned content that is not text.
- **`invalid_options` or `invalid_question`:** a missing or out-of-range option, duplicate source names, or an empty question.
- **The run rejects with your abort reason:** the `signal` aborted, and no call started after that.

<details><summary>Source</summary>

The error codes, the plan checks and the citation mapping are in `packages/core/src/sub-question-engine.ts`, with their cases in `packages/core/src/sub-question-engine.test.ts`.

</details>

## Related

<!-- cards -->
- [Answer from retrieved documents](answer-from-retrieved-documents.md): the cited synthesis each step uses.
- [Combine keyword and vector search](hybrid-search.md): a stronger retriever for each source.
<!-- /cards -->

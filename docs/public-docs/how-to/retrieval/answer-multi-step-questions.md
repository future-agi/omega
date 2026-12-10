# Answer multi-step questions
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retrieval/multi-step-query-engine.ts applies-to=sdk -->

Answer a question whose later sub-questions depend on earlier answers, such as "Who leads the team that owns the billing service, and where are they based?". A multi-step query engine asks one sub-question at a time, answers it from your retriever, and writes the next from what it learned. It then writes one answer whose citations lead back to the documents.

## Before you start

- Use a built checkout: follow [Installation](../../get-started/installation.md).
- Have a retriever that returns documents with an `id`, such as the BM25 retriever below or a vector store retriever from [Use any memory backend as a vector store](any-memory-backend-as-a-vector-store.md).
- Have a model provider. The check below uses a function model, so it needs no key and no network.
- Read [Answer from retrieved documents](answer-from-retrieved-documents.md): each step answer is a cited `synthesizeResponse` call.

Use this page when the second question cannot be written before the first is answered. For independent parts, one per named source, use [Answer questions across sources](answer-questions-across-sources.md): it plans every sub-question in one call.

## Steps

<!-- steps -->
### Create the engine and ask

Give the engine one `retriever` (1) and a model. The other options:

- `indexSummary` (2) tells the step model what the documents hold.
- `maxSteps` (3) caps the steps in one `ask`, from 1 to 10. The default is 3.
- `earlyStopping` (4), exactly `true` or `false`, lets the step model reply `{"done": true}` once the answers suffice. The default is `true`.
- `synthesis` (5) sets the `synthesizeResponse` mode and token budget.
- `maxCalls` (6) caps every model call in one `ask`. The default is 32.

<!-- include: examples/docs/how-to/retrieval/multi-step-query-engine.ts#L11-L22 -->
```ts
/** One engine over one retriever; the step model writes each next sub-question from the earlier answers. */
export function createEngine(model: ModelProvider) {
  return createMultiStepQueryEngine({
    retriever: createBM25Retriever(wiki, { k: 1 }), // (1)
    model,
    indexSummary: "An internal wiki about teams, owners and people.", // (2) shown to the step model
    maxSteps: 4, // (3) the most steps one ask runs
    earlyStopping: true, // (4) the step model may reply done
    synthesis: { mode: "compact", maxInputTokens: 2_000 }, // (5) each synthesis call's prompt budget
    maxCalls: 12, // (6) every step call, step answer and the final answer together
  });
}
```

### Read the result

`ask(question)` repeats one loop. A model call reads the question, the index summary and every earlier question and answer pair, and replies with a JSON object: `{ "question": "..." }` for the next sub-question, or `{ "done": true }`. The engine retrieves for the sub-question and answers it with citations. When the first reply is `done`, the original question is answered as step 1. A final call then answers the question from the numbered step answers.

<!-- include: examples/docs/how-to/retrieval/multi-step-query-engine.ts#L24-L31 -->
```ts
/** Ask a question that needs two hops and print each step, the answer and the cited documents. */
export async function main(model: ModelProvider, question = "Who leads the team that owns the billing service, and where are they based?") {
  const result = await createEngine(model).ask(question);
  for (const [index, step] of result.steps.entries()) console.log(`step ${index + 1}: ${step.question} -> ${step.answer}`);
  console.log(`answer: ${result.answer}`);
  console.log(`sources: ${result.sourceIds.join(", ")} (stop: ${result.stopReason}, calls: ${result.calls})`);
  return result;
}
```

The final `answer` cites steps: `[2]` means `steps[1]`. `citedSteps` lists the cited numbers. `sourceIds` holds the document ids that those cited steps cited, in order of first citation. Each entry of `steps` has its `question`, `answer` and `sourceIds`; its own `[n]` citations refer to the documents retrieved for that step. `calls` counts every model call, and `usage` sums what they reported.

`stopReason` says why the loop ended:

- `answered`: the step model replied `{"done": true}`.
- `max_steps`: `maxSteps` steps were answered.
- `repeated`: the model repeated an earlier sub-question, which is not answered again.
<!-- /steps -->

<details><summary>Source</summary>

`createMultiStepQueryEngine`, `decomposeNextStep`, `MultiStepQueryEngineError`, the step prompts (`STEP_DECOMPOSE_PROMPT` and `STEP_DECOMPOSE_NO_STOP_PROMPT`) and the limits (`MULTI_STEP_QUERY_ENGINE_LIMITS`) are in `packages/core/src/multi-step-query-engine.ts`, with their cases in `packages/core/src/multi-step-query-engine.test.ts`. `createBM25Retriever` is in `packages/core/src/bm25-retriever.ts`.

</details>

## How each step runs

- **Step reply:** one call. A code fence around it is allowed. It must be exactly `{ "question": "<non-empty string>" }` or `{ "done": true }`.
- **What the step model sees:** each earlier answer cut to 4,000 characters, without its citation numbers. Past 24,000 characters in all, the oldest steps are left out of the prompt but stay in the result.
- **Step answers:** the retriever's documents go to `synthesizeResponse` with `citations: true`. A step with no documents gives an empty answer and makes no call.
- **Prompts:** `earlyStopping: false` does not offer `done`. A custom `stepPrompt` must contain `{summary}`, `{question}` and `{steps}`.
- **Final answer:** the numbered step answers go to `synthesizeResponse` with the question. Its citations map to steps, then to documents.
- **Budget and cancellation:** the call that would exceed `maxCalls` is not made. A `signal` stops the run, which rejects with its reason.

To write one step yourself, call `decomposeNextStep(question, previousSteps, { model })`. It returns `{ question }` or `{ done: true }`, and takes at most 100 `previousSteps`.

## Check that it works

From the repository root, run the example with the test's stand-in model. This prints the results without running the assertions:

<!-- verified-by: examples/docs/how-to/retrieval/multi-step-query-engine.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/multi-step-query-engine.test.ts --example
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/retrieval/multi-step-query-engine.test.ts --example -->
```text
step 1: Which team owns the billing service? -> The payments team owns the billing service. [1]
step 2: Who leads the payments team? -> Priya Raman leads the payments team. [1]
step 3: Where is Priya Raman based? -> Priya Raman is based in Lisbon. [1]
answer: Priya Raman leads the payments team, which owns billing [1][2], and is based in Lisbon [3].
sources: wiki-billing-owner, wiki-payments-lead, wiki-priya-base (stop: answered, calls: 8)
```

The stand-in's final answer cites all three steps, so `sourceIds` names one page for each. To run the assertions, omit `--example` and put `--test` before the test file path.

## If something goes wrong

Every failure is a `MultiStepQueryEngineError` with a `code`. Its message does not contain question, document, prompt or answer text. `step` gives the failing step's number.

- **`invalid_step`:** a step reply was not exactly `{ "question" }` or `{ "done": true }` JSON, or was too long. Use a model that follows JSON instructions well.
- **`retrieval_failed`:** the retriever threw, or returned something that is not documents. It is the `cause`.
- **`synthesis_failed`:** a step answer or the final answer failed in `synthesizeResponse`, whose error is the `cause`.
- **`max_calls_exceeded`:** the run needed more calls than `maxCalls`. Raise it or lower `maxSteps`.
- **`model_failed`, `model_declined`, `invalid_response`, `invalid_options`, `invalid_question`:** a step call failed or was declined, returned non-text, or an input is bad.

<details><summary>Source</summary>

The error codes, the step reply checks and the citation mapping are in `packages/core/src/multi-step-query-engine.ts`, with their cases in `packages/core/src/multi-step-query-engine.test.ts`.

</details>

## Related

<!-- cards -->
- [Answer questions across sources](answer-questions-across-sources.md): split a question into independent parts, one per source.
- [Answer from retrieved documents](answer-from-retrieved-documents.md): the cited synthesis each step uses.
<!-- /cards -->

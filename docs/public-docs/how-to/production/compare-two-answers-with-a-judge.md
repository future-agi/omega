# Compare two answers with a judge
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/production/hp2/compare-two-answers-with-a-judge/compare-answers.test.ts applies-to=sdk -->

Decide whether an answer beats a reference answer, with a judge model that is asked twice in opposite orders, or score how close two texts are by their embeddings. The score is computed from the verdicts.

## When to use

- **You compare a new answer with a known good one** and want a win, tie or loss ([Steps](#steps)).
- **You distrust a judge's first-position preference** ([Order swap and ties](#decide-which-answer-is-better)).
- **You want a cheap closeness check** with no judge ([Semantic similarity](#score-semantic-similarity)).
- **You grade rows with `runModelGradedEval`** ([As a scorer](#use-the-evaluators-as-scorers)).

## When not to use

- **The answer is a fixed string.** An exact or regex judge is cheaper ([Write an eval suite](write-an-eval-suite.md)).
- **You grade one answer against a rubric.** Use [Write a model-graded judge](write-a-model-graded-judge.md).
- **You score retrieval.** Use [Evaluate retrieval-augmented answers](evaluate-retrieval-augmented-answers.md).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A judge model behind a `ModelProvider`. The page's check uses a scripted provider, so it needs no key and no network.
- The question, the answer to evaluate and the reference answer. Semantic similarity also needs an embedder.

## Steps

<!-- steps -->
### Decide which answer is better

`evaluatePairwise` shows the judge the answer as A and the reference as B (1). With `enforceConsensus`, the default, it asks again with the order flipped and maps the verdict back. Agreeing verdicts stand. Disagreeing verdicts give a tie, so a judge that prefers whatever comes first cannot decide the result (2). Score: answer 1, tie 0.5, reference 0.

<!-- include: examples/docs/how-to/production/hp2/compare-two-answers-with-a-judge/compare-answers.ts#L31-L45 -->
```ts
  const consistent = await evaluatePairwise({ // (1)
    question: QUESTION,
    answer: ANSWER,
    reference: REFERENCE,
    provider: scriptedJudge([
      '{"winner":"A","reason":"It also says where the money goes."}',
      '{"winner":"B","reason":"It also says where the money goes."}'
    ])
  });
  const biased = await evaluatePairwise({ // (2)
    question: QUESTION,
    answer: ANSWER,
    reference: REFERENCE,
    provider: scriptedJudge(['{"winner":"A","reason":"First is better."}', '{"winner":"A","reason":"First is better."}'])
  });
```

<!-- annotations -->
1. Both calls pick the answer, so the verdict is `answer` and the score is 1. `details` holds `firstVerdict`, `swappedVerdict`, `consistent` and the judge's `reasons`.
2. The judge picks the first answer in both orders: the first call says `answer`, the second says `reference`. They disagree, so the verdict is a tie with `consistent: false`. A first-call tie still runs the second call.

### Score semantic similarity

`evaluateSemanticSimilarity` embeds `[answer, reference]` in one call and returns the cosine (1). `score` is the cosine clamped to 0..1, `similarity` is the raw cosine and `passing` says whether it reaches `threshold` (default 0.8).

<!-- include: examples/docs/how-to/production/hp2/compare-two-answers-with-a-judge/compare-answers.ts#L46-L46 -->
```ts
  const similarity = await evaluateSemanticSimilarity({ answer: ANSWER, reference: REFERENCE, embedder, threshold: 0.5 }); // (1)
```

<!-- annotations -->
1. The fixed vectors give a cosine of 0.6, which passes the 0.5 threshold. A vector with no length gives similarity 0.

### Use the evaluators as scorers

`createPairwiseScorer` and `createSemanticSimilarityScorer` return a `ModelGradedEvaluatorScorer`. The row's reference is `expected` and the graded answer is `actual` (1):

<!-- include: examples/docs/how-to/production/hp2/compare-two-answers-with-a-judge/compare-answers.ts#L47-L54 -->
```ts
  const scorer = createPairwiseScorer({ // (1)
    question: QUESTION,
    provider: scriptedJudge([
      '{"winner":"A","reason":"Better."}',
      '{"winner":"B","reason":"Better."}'
    ])
  });
  const graded = await runModelGradedEval([row("refunds", REFERENCE)], "app", { outputs: { app: { refunds: ANSWER } }, scorer });
```

<!-- annotations -->
1. The scorer's score is 1 for a win, so a row passes at the default threshold only when the answer wins in both orders.
<!-- /steps -->

<details><summary>Source</summary>

The evaluators, the scorer factories and the reply checks are in `packages/core/src/pairwise-evaluators.ts`.

</details>

## Check that it works

CI runs the example with scripted judge replies and checks each score and call count:

<!-- verified-by: examples/docs/how-to/production/hp2/compare-two-answers-with-a-judge/compare-answers.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/compare-two-answers-with-a-judge/compare-answers.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/production/hp2/compare-two-answers-with-a-judge/compare-answers.ts -->
```text
consistent win: answer, score 1
position bias: tie, score 0.5, consistent false
similarity 0.60, passing true
scorer pass rate 1
```

This checks the arithmetic and the plumbing. A live judge's verdicts vary with its model, so do not compare scores across judge models.

## Options

`evaluatePairwise` takes `question`, `answer` and `reference`, plus:

- **`provider`**: the judge's `ModelProvider`.
- **`enforceConsensus`**: ask a second time with the order flipped (default `true`). Without it there is one call, and `swappedVerdict` and `consistent` are `null`.
- **`criteria`**: what a better answer means, in at most 2,000 characters.
- **`model`, `maxCalls`, `maxReplyChars`, `signal`**: as for the [retrieval evaluators](evaluate-retrieval-augmented-answers.md#options). With `maxCalls: 1` and consensus, the second call is not sent and the evaluation throws `max_calls_exceeded`.

`evaluateSemanticSimilarity` takes `answer`, `reference`, `embedder`, `threshold` (0 to 1, default 0.8) and `signal`.

Texts are at most 100,000 characters (`PAIRWISE_EVALUATOR_LIMITS.maxTextChars`), a judge reason is cut at 2,000 and a vector has at most 65,536 dimensions.

## Limits

> [!WARNING]
> **Limits.**
> - The verdict is only as good as the judge. The order swap removes a preference for the first position, not a preference for longer answers.
> - A tie means the judge disagreed with itself (`consistent: false`) or called the answers equal (`consistent: true`, or `null` with `enforceConsensus: false`).
> - Embedding similarity measures closeness of meaning in the embedder's space. A wrong answer that restates the question can score high.
> - `omega eval` and `app.evaluate` have no judge kind for these evaluators; run them from your code or as a `runModelGradedEval` scorer.

## If something goes wrong

Every failure is a `PairwiseEvaluatorError` with a `code`, except a non-boolean `enforceConsensus`, which throws a `TypeError` (`evaluatePairwise: enforceConsensus must be true or false.`). No message includes the question, answers, criteria or judge reply.

- **`invalid_judge_reply`:** the judge did not return `{"winner": "A" | "B" | "tie", "reason": "..."}`. Use a model that follows JSON instructions.
- **`invalid_input`:** a blank or over-long text, a threshold outside 0 to 1, or a bad option.
- **`invalid_embedding`:** the embedder did not return exactly two equal-length vectors of finite numbers. A sparse array or a Proxy counts as malformed.
- **`max_calls_exceeded`:** raise `maxCalls`.
- **`model_failed`:** the provider or embedder threw. See [Model provider errors](../../help/troubleshooting/model-provider-errors.md).

## Related

<!-- cards -->
- [Evaluate retrieval-augmented answers](evaluate-retrieval-augmented-answers.md): faithfulness, relevancy, precision and recall.
- [Write a model-graded judge](write-a-model-graded-judge.md): one rubric judge against a reference answer.
- [Write an eval suite](write-an-eval-suite.md): exact checks that run on every change.
<!-- /cards -->

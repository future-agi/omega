# Work-agent evals

## Purpose

Provide reusable artifact-quality, scorecard, and work-agent metrics for benchmark
campaigns without treating the evaluator implementation itself as evidence.

## Status and claim

- Status: active.
- Allowed claim: the named eval tests and receipt contracts pass.
- Non-claim: no campaign score exists until a run binds immutable inputs, executed
  attempts, grader results, and an official receipt.

Reusable evaluator code remains under `packages/bench/src/work-agent-evals/`.
Campaign manifests and raw results belong under
`.omega/experiments/work-agent-evals/`, which is not tracked.

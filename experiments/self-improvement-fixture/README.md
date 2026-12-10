# Self-improvement benchmark inputs

## Purpose

Document the static inputs used to exercise benchmark import and release-gate
plumbing without checking generated runs or results into the repository.

## Status and claim

- Status: fixture.
- Grader: supplied by an external run.
- Allowed claim: the input and output contracts are documented and covered by tests.
- Non-claim: no model or agent improved, and no external benchmark ran.

The static inputs remain at `examples/self-improvement-benchmark/`. Follow its
README to import an externally produced run.
Generated gate and release output belongs under
`.omega/experiments/self-improvement-fixture/`.

# Experiment policy

## Before a run

- Assign an owner and freeze the experiment question, source commit, dirty-state
  hash, command, public environment, immutable inputs, grader, budget, and success
  threshold.
- Record secret environment variable names only. Never store secret values,
  private grader content, passwords, browser cookies, or OAuth tokens.
- Distinguish deterministic fixtures, simulations, live-provider calls, browser
  calls, external graders, and microVM execution before approving the claim.

## During a run

- Write output under `.omega/experiments/<experiment-id>/<run-id>/`.
- Treat process completion, grader result, and product decision as separate facts.
- Do not let an agent inspect hidden grader data or promote its own output without
  the configured independent gate.
- Keep enough provenance to reproduce the result: commit, diff hash, input hashes,
  model/provider identity, toolchain/container versions, and resource/spend data.

## After a run

- Keep raw and private artifacts in the approved external artifact store or local
  ignored output root.
- Promote only small, redacted evidence to an `evidence/` directory beside the
  experiment manifest. Include hashes, visibility, retention, and the narrow
  claim it supports, then list the file in the manifest.
- Record `adopt`, `reject`, `iterate`, or `inconclusive` with date and reviewer.
- Never silently revise a completed run record. Add a new run and supersede the old
  decision explicitly.

## Generated code and patches

- Run task workspaces, candidate patches, downloaded repositories, temporary
  verifier programs, and solver-generated code only under
  `.omega/experiments/<experiment-id>/<run-id>/workspaces/` or an approved external
  ephemeral workspace.
- Do not copy raw solver output into `docs/`, `examples/`, `packages/`, or `rsi/`.
  Git history and the experiment receipt retain provenance without making run
  debris part of the maintained product tree.
- Promote a useful result only as an intentional source change with a named owner,
  focused tests, review, and a manifest link to the experiment that justified it.
  Rewrite task-specific paths, secrets, grader assumptions, and run identifiers
  before promotion.
- A deterministic fixture may retain generated-looking code only when it is small,
  stable, consumed by a test, and explicitly classified by an experiment manifest.
  The [self-improvement fixture](self-improvement-fixture/README.md) is the current
  example; its contents are not a quality or benchmark claim.

## Branch lifecycle

- Human feature branches should be deleted after merge. Warn owners after 30 days
  of inactivity; archive approved exceptions with a tag before branch deletion.
- Generated `omega/chat/**` branches expire seven days after completion unless
  checked out or explicitly held.
- Generated RSI population branches expire after 14 days. Retain a promoted genome
  with a tag and manifest containing base SHA, tip SHA, score, owner, and run id.
- Never remove a branch attached to a dirty worktree. Notify its owner first.
- Do not use `git branch --merged` alone after a squash. Compare patches and trees,
  as recorded in [the RSI lineage audit](rsi-lineage/README.md).

# Experiment title

## Question

State one falsifiable question.

## Status and claim

- Status: `planned`, `ready`, `active`, `completed`, `held`, `archived`, or
  `fixture`.
- Evidence class: deterministic fixture, simulation, live provider, browser E2E,
  state scale, external grader, or microVM.
- Allowed claim: state exactly what a passing run would prove.
- Non-claim: state what it would not prove.

## Ownership

Name the owning team or subsystem and the person responsible for approving spend
or external publication.

## Reproduction

Record prerequisites, source commit, immutable inputs, command, model/provider,
budget, grader, and acceptance threshold. Commands must write to
`.omega/experiments/<experiment-id>/<run-id>/`.

## Evidence

List reviewed evidence retained in the repository. Raw output remains local or in
the approved external artifact store.

## Decision

Record the result, known limitations, and the source change accepted or rejected
because of the experiment.

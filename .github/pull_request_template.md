<!--
Keep this short and factual. Reviewers here care most about two things:
what you verified, and what you did not.
-->

## What this changes

<!-- One or two sentences. Why, not just what. -->

## Verification

<!--
List the commands you actually ran and their outcome. Say plainly which checks
you did NOT run and why — an honest gap is fine; an unstated one is not.

  pnpm --filter <pkg> test        ->
  pnpm typecheck                  ->
  pnpm check:product-boundary     ->
-->

- [ ] Tests cover the new behaviour, including its failure path
- [ ] No existing test was deleted, skipped, or weakened to make this pass

> Two ways these suites mislead under load: a concurrent build wipes `dist/`
> (`clean-package-dist.mjs`) and produces spurious module-resolution failures, and
> the PTY-backed TUI tests time out under CPU contention. Re-run a failing file in
> isolation before believing it. Never pipe a test command through `tail` — the
> pipe returns the pipe's exit code and a red suite looks green.

## Boundary and claims

- [ ] Stays inside the public framework; imports nothing from the private product repository
- [ ] Public contracts (exports, schemas, CLI behaviour) are unchanged, or the
      break is documented with migration guidance
- [ ] Any readiness, benchmark, or performance claim is tied to reproducible
      evidence produced by this change — a fixture, simulation, or plan is not
      presented as a measured result

## Omega Hub entry (delete this section if the pull request adds none)

- [ ] One community entry in this pull request, under `hub/<id>/`, and `author.github` is my GitHub handle
- [ ] `omega hub check <id> --record` passes, and I read the new `demo.cast`: no paths, no secrets, the same lines every run
- [ ] `omega.hub.json` names the keys a live run reads, never their values, and `.env.example` has empty values
- [ ] The README says what the entry does, how to run it with no key and how it works, with no claims of adoption or guarantees
- [ ] `featured`, `hidden` and a maintainer author are set only by maintainers, with the labels `hub-featured`, `hub-moderation` or `hub-maintainer`

## Anything a reviewer should push back on

<!-- Known weaknesses, deferred work, or a decision you are unsure about. -->

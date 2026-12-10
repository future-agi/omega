# RSI G1 entry

A headless entry for one generation of a self-improvement loop on a learned text block. It is designed and has
not been run. It supports no claim.

## What the loop is

`node rsi/runtime/g1-entry.mjs` runs one generation and exits. An external stage runner starts it once per
generation. That stage runner owns the tasks, the meter, the budget and the model. The command gets four inputs
and two options:

- the generation number;
- a JSON list of the task ids it may use;
- the previous generation's artifact (generation 1 gets a 0-byte file);
- a path for its own artifact;
- optionally, the Omega commit, which is only logged;
- optionally, `--on-cap-mid-round keep-incumbent|keep-passed-candidate`, what a generation keeps when a cap error
  ends a round (step 5). The default is `keep-incumbent`.

It reaches the stage runner over one line channel, one JSON object per line: requests on standard output and
replies on standard input. It has two calls, `trial(taskId, seed, block)` and `chat(messages, maxTokens)`.

The artifact is a learned block. That is plain text of at most 6000 code points, which the harness adds under
`## Learned guidance`. It is cut and stripped exactly as the stage runner cuts it, so the block the loop measured
is byte for byte the block it ships.

A generation runs like this:

1. It measures the incumbent block on a fixed minibatch: 4 tasks x 2 seeds, chosen by a sha256 ordering keyed on
   the generation. The tasks come only from the given list and the seeds only from 5 to 8.
2. Each round, two proposers ask the model for at most three edits to the numbered rules.
   - One proposer reads failed conversations and their evaluations.
   - The other compares a passed conversation with a failed one.
   - A proposed block that was already measured, or is already queued, in this generation is not measured again.
     No trial is spent on it. It counts in `repeatsSkipped`, under one of three kinds: the incumbent itself, a
     block of the same round, or a block of an earlier round.
3. Each candidate block runs on the same minibatch. It is kept only under Omega's shipped paired no-regression
   rule, `newSolvesVerdict` in `rsi/components/population-selection.mjs`, imported unchanged. The rule needs at
   least one new solve and no regression, on the (task, seed) pairs where both sides have a verdict.
   - A trial row is recorded as `pass`, `fail`, `timeout_arm`, `cap_arm`, `infra` or `invalid`. Only `pass` and
     `fail` are verdicts. A pair with a row of one of the other four values is dropped from both sides, and the
     row's value is the cause of the drop.
   - A value outside the six, or none, is a contract drift. It breaks the channel: the command exits 4 and the
     stop line names the reason `recorded-value-outside-contract`. It is never counted as `invalid` in its place,
     and the value itself is never printed.
   - Evidence from the candidate alone never promotes.
   - When no candidate qualifies, the incumbent stays.
4. When two candidates qualify, one merge call proposes a child. The child is kept only if it beats both parents
   and the incumbent. A child that is a block already measured is skipped and counted as a repeat, under the
   first kind that fits: the incumbent, then a block of the same round, then a block of an earlier round.
5. The generation ends in one of five ways.
   - A cap error from the stage runner. The generation ends. With `keep-incumbent` it keeps the incumbent as the
     round began. With `keep-passed-candidate` it looks at the candidates of that round that were fully measured
     and passed the rule against that incumbent (a merge child only when it was kept). It keeps the first of them
     by the loop's own ranking, the one a round promotes with: more new solves first, then fewer code points, then
     proposal order (the failures proposer, the contrast proposer, then a kept merge child). When none passed, it
     keeps the incumbent. Nothing half measured is kept, and without a cap the two values run the same generation.
     The generation's record says what the cap cut short, in `capRound` (below): how many candidates the round
     produced to measure, how many were fully measured, and whether the kept block is a candidate, chosen among the
     fully measured ones only, or the incumbent.
   - A refusal. The run is void, and the command exits 3.
   - The incumbent has no failed pair left.
   - The round bound, 8, is reached.
   - An error: the channel broke (a recorded value outside the six included), a request failed a local check, or
     the loop failed in another way. The command exits 4.

   In the first four ways the current incumbent is written and the end line is sent. On an error the incumbent is
   written too, and the command exits 4. After a broken channel no end line is sent; after any other error it is.
   When the artifact cannot be written, no end line is sent and the command exits 4, after a refusal too. So exit 3
   always means that the artifact was written and the end line was sent.

The loop follows the variation, selection and recombination round of `packages/core`
(`evolutionary-round.ts`, `recombination.ts`). In place of a scalar fitness it uses Omega's paired rule. The
proposer prompts, the channel client and the block normalizer are new code. Every prompt carries the sentence
"Do not mention names, ids or order numbers."

What the command does not have:

- a tool layer;
- web search, fetch or foraging;
- memory or a brain;
- a provider module;
- git, a child process or a network module.

Its global `fetch` refuses. Standard output carries channel lines only. Logs go to standard error. None holds a
task id or model text.

- `G1-SETTINGS {...}`, once at the start, names `protocol` `omega-g1-entry/v3` and `loop`
  `omega-g1-generation-loop/v3`, and holds the frozen settings whole under `settings`: 4 tasks x 2 seeds, the
  seeds 5 to 8, 2 proposers, 8 rounds, 3 edits per reply and 6 per merge, maxTokens 1200 per proposer and 1500 per
  merge, the stop when the incumbent has no failed pair (`stopWhenIncumbentHasNoFailedPair`), and the
  `onCapMidRound` value the run used. The frozen values and the two `onCapMidRound` values are code in the entry's
  files, so the entry hash binds them; the value a run uses is chosen on the command line and is not bound.
- `G1-SUMMARY {...}`, once at the end, has these 12 keys in this order: `generation`, `chat` and `trial` (`calls`
  and `ids`, in the order sent), `capped`, `onCapMidRound`, `capRound`, `refused`, `droppedPairs`,
  `droppedPairComparisons`, `repeatsSkipped`, `repeatsSkippedByKind` and `artifactSha256`.
  - `onCapMidRound` is the value G1-SETTINGS printed, `keep-incumbent` or `keep-passed-candidate`.
  - `capRound` is `null` when no cap ended the generation. When a cap did, it is an object with the keys `round`,
    `proposed`, `fullyMeasured` and `kept`, in that order, the same object as on the loop's `G1-LOG` stop line
    (which has no `capRound` without a cap). `round` is the round the cap fell in (0 when it fell while the first
    incumbent was being measured). `proposed` counts the blocks that round produced to measure: proposals that
    became candidates, and a merge child once it was made (a skipped repeat is not one). `fullyMeasured` counts
    those whose measurement completed before the cap. `kept` is `"candidate"` when `keep-passed-candidate` kept
    the first by the loop's ranking among the fully measured candidates that passed, and `"incumbent"` when none
    of them passed or the value was `keep-incumbent`.
  - `droppedPairs` counts rows without a verdict that dropped a pair in a comparison of a candidate (a merge child
    included) against the incumbent. Comparisons of a merge child with its parents do not count here. Each such
    row counts once, with its own value as the cause, under the side of the trial that produced it:
    `championOnly` for the incumbent's trial, `candidateOnly` for a candidate's trial (a merge child's included).
    A promoted candidate's row stays under `candidateOnly` and is not counted again when it is the incumbent's.
    The order in which candidates are measured decides nothing here. There is no `both` side: a row comes from
    one trial. Each side holds `rows`, the rows it counts, and one count per cause (`timeout_arm`, `cap_arm`,
    `infra`, `invalid`), so a side's causes add up to its `rows`, and `droppedPairs.rows` is the sum of the two
    sides.
  - `droppedPairComparisons` counts dropped pairs, summed over every comparison of the generation, a merge child
    against both parents included, split `championOnly`, `candidateOnly` and `both` (a pair with no verdict on
    either side).
  - `repeatsSkippedByKind` counts proposals and merge children that were not measured because the block was
    already measured or queued in this generation, by kind: `incumbent` (the incumbent itself), `sameRound` (a
    block of the same round) and `earlierRound` (a block of an earlier round). `repeatsSkipped` is their sum.

Exit status:

| Status | When |
| --- | --- |
| 0 | A normal finish or a cap error. |
| 2 | Bad arguments or unreadable inputs, before any channel line. |
| 3 | A refusal, with the artifact written and the end line sent. |
| 4 | The channel broke (a recorded value outside the six, or none, included), a request failed a local check, or the artifact or the end line could not be written (after a refusal too). |
| 5 | An environment variable whose name begins `OMEGA_MODEL_RELAY_` is present, before any channel line. |

## Status and claim

- Status: `planned`. The loop is designed, and nothing has been run.
- Evidence class: deterministic fixture. Its tests run against the vendored hand-over fake adapter and the dev
  tasks in this folder.
- Allowed claim: none yet.
- The sentence every number from this loop carries: this is a headless loop built for this measurement from
  Omega's shipped selection rule and the round of `packages/core`, and Omega's `evolve` and `drive` commands were
  not measured.
- The loop ships in the product tree at the measured commit. Any claim wording is about this loop. Whether a
  claim may be made of it is the owner's decision.
- Non-claim: a run against the fake adapter or the dev tasks says nothing about any benchmark.

## Development rule

The entry is built and tried only on two things:

- the hand-over fake adapter, vendored verbatim under `fixtures/handover-fake-adapter/` with its four sha256
  values pinned in `rsi/runtime/g1-entry.test.mjs`;
- the tasks written for this purpose under `dev-tasks/`.

It is never built or tried on a task of any published benchmark, under any name. `development-record.json` lists
every dev task with a one-line description and the sha256 of its exact bytes. Its `frozenSettings` section says
how the frozen settings were set and what they were exercised on. They were set from budget arithmetic before any
trial. They were exercised only on the dev tasks and the made-up tasks of the hand-over fake adapter, with the
seeds 5 to 8, and with the dev stub's scripted replies or the fake adapter's made-up chat in place of a model. No
live model was called. The statement in it is not signed. A person signs it, not an agent, and no run is
recorded in it yet.
What the RSI arm was developed on is attested by its builders.

## Ownership

Owned by `rsi`. The project owner approves any spend, any claim and any publication.

## Reproduction

The tests run in the cloud, not on a developer laptop. Run them from the repository root:

```
node --test rsi/components/g1-learned-block.test.mjs rsi/components/g1-generation-loop.test.mjs rsi/runtime/g1-handle-channel.test.mjs rsi/runtime/g1-entry.test.mjs
OMEGA_G1_FAKE_ADAPTER_DIR="$PWD/experiments/rsi-g1-entry/fixtures/handover-fake-adapter" node --test rsi/components/g1-learned-block.test.mjs rsi/components/g1-generation-loop.test.mjs rsi/runtime/g1-handle-channel.test.mjs rsi/runtime/g1-entry.test.mjs
node rsi/runtime/g1-entry.mjs --print-entry-sha256
```

The second command also runs the fake-backed cases, and they need `python3`. The entry hash is the sha256 of the
lines `<sha256 of the file>  <path>`, one per file of `rsi/runtime/g1-entry.files.json`, sorted by repository path
in byte order (not by hash).

Raw output goes under `.omega/experiments/rsi-g1-entry/` and is never committed.

## Evidence

None.

## Decision

None yet.

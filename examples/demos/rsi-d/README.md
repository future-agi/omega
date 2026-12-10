# RSI demo, part d: population self-improvement

Three improvement loops ("islands") work on one small function at the same time. They share their
best versions after every round. A change is kept only when a fixed evaluator scores it higher than
the version it replaces. At the end, one generation of a git-branch population runs in a temp
repository.

Everything shown here is code Omega already ships, from `@omega/core`:

- `runDistributedRsi`: runs the islands, shares each island's best version through an elite
  pool, and picks a global best.
- `recursivelySelfImprove`: the loop inside each island. It keeps a candidate only when the
  evaluator says it passes and its fitness is strictly higher.
- `evolveBranchPopulation` and `createGitBranchStore`: a population of git branches. A child
  branch gets a change only when that change's check command passes in the child's worktree.

The demo adds the task, the evaluator, the coders and the printing. It adds no product code.

## The task

`parseDuration(text)` turns `"1h 30m"` into seconds. The evaluator (`task.ts`) runs 12 fixed
checks: units s, m, h and d; combined parts; spaces; decimals; upper case; and `null` for empty
text, unknown text and non-strings. The score is the number of checks that pass. The start
version reads seconds only and scores 2/12.

Each island has a focus:

- `units`: which time units the function reads.
- `input`: bad or messy input.
- `format`: spaces between parts and decimal numbers.

## Commands

From the repository root, after `pnpm install` and `pnpm --filter "@omega/core..." build`:

```sh
# No model. Each island has a fixed list of edits (task.ts). No key, no network.
node --import tsx examples/demos/rsi-d/demo.ts --scripted

# A real model writes each island's changes. Records fixtures/live-run.json.
node --import tsx examples/demos/rsi-d/demo.ts --live

# Replays fixtures/live-run.json. No key, no network.
node --import tsx examples/demos/rsi-d/demo.ts --replay

# The tests (also part of `pnpm test`).
node --import tsx --test examples/demos/rsi-d/demo.test.ts
```

`--live` reads its model route from the environment. Set one of these:

| Route | Variables | Model |
| --- | --- | --- |
| OpenAI-compatible Chat Completions (Omega's `gatewayModel()`) | `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL`, and `OMEGA_MODEL_API_KEY` if the endpoint needs a key | the id in `OMEGA_MODEL`, for example `deepseek/deepseek-v4.1-flash-1017` |
| Anthropic Messages | `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` | `claude-sonnet-5-5` |

When both are set, the OpenAI-compatible route is used. `--provider=openai-compatible` or
`--provider=anthropic` picks one. `--check-route` prints which route `--live` would use, and calls nothing. The demo
never prints a key or a base URL; it prints the route and the model id. With no route it prints a
`NEEDS-MODEL-ROUTE` line that names the missing variables, and exits with code 2.

A model call that fails (an HTTP error or a network error) does not stop the run. It counts as a
candidate that changes nothing, so it is discarded, and its line says `model call failed`. The
failure is recorded too, so a replay shows the same line.

`--pace=<ms>` waits after each printed line, so a recording can be read.

### Record the live video in one command

```sh
examples/demos/rsi-d/record.sh <out-dir> [--provider=anthropic|openai-compatible]
```

It installs and builds, checks the route, runs `--live` under asciinema, writes
`fixtures/live-run.json`, runs the tests (which now replay that recording), and renders
`<out-dir>/rsi-d-live.gif` with agg and `<out-dir>/rsi-d-live.mp4` with ffmpeg. It stops if the
live run fails, or if every model request in it failed. It needs `node` 22, `pnpm`, `asciinema`,
`agg`, `ffmpeg`, `git`, `curl` and `python3` on `PATH` (or set `ASCIINEMA`, `AGG`, `FFMPEG`). It
does not use system fonts: it downloads DejaVu Sans Mono 2.37 from the project's GitHub release,
checks its sha256, and passes it to agg. `PACE_MS` (default 1500) sets the wait after each line.
Commit `fixtures/live-run.json` and `rsi-d-live.cast` afterwards.

The recording keeps only what a replay needs: each reply's message content, tool calls, finish
reason and token counts. It drops reasoning text, provider metadata, response ids and costs, and
it never holds a request header or a key. Each exchange names its request by `requestDigest`
(`sha256:<hex>` of the request's model, system and messages); the format is described in
[`fixtures/README.md`](fixtures/README.md). A replay serves the copies of one request in the order
the live run sent them and fails with `ReplayDivergedError` when the run asks for a reply the
recording does not hold, or leaves one unused.

## What each line means

```text
epoch 1 format starts from the best version of island units (6/12)
epoch 1 format tried: allow spaces between parts; score 7/12 vs 6/12 -> KEPT
epoch 2 units  tried: store a minute as 100 seconds (a typo); score 4/12 vs 7/12 -> DISCARDED (not higher)
epoch 1 best per island: format 7/12, units 9/12, input 5/12
population: global best by epoch 6/12 -> 9/12 -> 10/12 -> 11/12; stopped: epochs_exhausted
gate: 16 kept, all scored higher (16/16); 8 discarded, none scored higher (8/8) -> PASS
git: branch duration-g1-0 forked from main; committed [winner] (candidates/winner.js); dropped [discarded] (its check did not pass)
model calls: 0 (cap 300)
```

- `starts from`: the version the island got from the shared pool this round.
- `tried`: one candidate. Its score, the score of the version it would replace, and what the loop
  did. `KEPT` happens only when the new score is higher. A candidate with the same score is
  discarded too.
- `best per island`: the version each island hands to the pool at the end of the round.
- `global best by epoch`: the version the coordinator promoted, round by round.
- `gate`: the demo checks every decision against the scores. The test recomputes each score on
  its own.
- `git`: one generation on a real git repository in a temp directory. The child branch commits the
  winner, because its check passes there. The discarded candidate's check fails, so it is not
  committed.
- `model calls`: how many requests reached a model in the live run. After 300 the coders stop
  calling. A replay prints the live run's number; its replies come from the recording.

In the scripted run, the `format` island's "allow spaces" change scores no higher on the start
version (epoch 0, discarded). In epoch 1 the island starts from the `units` island's winner, and
the same change now scores higher and is kept. The final version holds changes from all three
islands.

## LIMITS

- **What a person gates.** Nothing in the loop asks a person. The evaluator decides. A person
  picks the checks, reads the result, and decides whether to use the winning version. The git
  step runs in a temp repository and is deleted at the end. Nothing is merged anywhere.
- **Replayed vs live.** `--scripted` uses no model: the edits are fixed in `task.ts`. `--replay`
  uses replies recorded by one `--live` run; the scores, the loops and the git step run for real
  each time. `--live` calls a real model.
- **One live recording.** `fixtures/live-run.json` and `rsi-d-live.cast` hold one `--live` run
  (OpenAI-compatible route, `deepseek/deepseek-v4.1-flash-1017`, 15 model calls). The test
  replays it and checks every printed line. `rsi-d-scripted.cast` shows the `--scripted` run. The
  record and replay code is also tested against a loopback stub server that speaks both wire
  formats. That stub is a test double, not a model.
- **Live takes vary.** This committed take reaches 11/12 (it still fails the decimal check) and
  another take reached 12/12; one model call in this take failed with a provider error and is
  shown as a discarded candidate (`model call failed`).
- **Model-written code runs in this process.** The evaluator runs each version in a `node:vm`
  context with a 200 ms limit per check. That stops endless loops. It is not a security boundary.
- **Small and fixed.** One function and 12 checks. A score here says how many of these checks
  pass, nothing more. This is not a benchmark, and no benchmark result is claimed.
- **Promotion is statistical.** The coordinator re-scores each island's version 500 times through
  a seeded random draw and promotes a new global best only when it is better with probability
  0.95. An island can hold a higher score than the global best for a round.
- **Which island gets which version.** The coordinator gives island i the i-th best version in the
  pool. The island order (`format`, `units`, `input`) is chosen so winners move between islands.
- **Order of lines.** The islands run at the same time. Each round's lines are printed together,
  island by island, after the round ends, and the coordinator re-scores the islands one at a time.
  This keeps a replay identical to its live run.
- **Not shown.** Islands on separate machines, a remote elite pool, a model pool, several goals
  (`runMultiGoalRsi`), and more than one git generation.

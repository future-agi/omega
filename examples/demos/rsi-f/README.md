# RSI demo, part f: the learning loop

This demo runs Omega's learning loop on a small help desk. Failed eval cases go in. The loop picks the smallest kind of fix, builds a candidate, and promotes it only when it wins on held-out questions and still passes older tasks on replay.

It uses only what `@omega/core` already ships: `evalSuite` and `createOmega().evaluate`, `weakTaskDatasetRowsFromLearningExperiences`, `runOmegaSelfLearningLoop`, `EchoOmegaTrainer`, `assembleReplaySet`, `InMemoryOmegaNegativeLearningStore`, `AnthropicMessagesProvider` or `gatewayModel`, and `withCallBudget` and `createReplayFetch` from `@omega/core/testing`. The loop is described in [The learning loop](../../../docs/public-docs/production/learning-loop.md).

## What it shows

Each step prints one line, with `[PASS]` or `[FAIL]`:

1. **Eval.** Ten support questions run on the deployed model (`claude-sonnet-5-5`, or the `OMEGA_MODEL` you name). They ask about store facts the model cannot know: the courier (Kestrel Post) and how refunds are paid (Bramble credit). All ten fail. Each failed case becomes a weak-task row with its failed judge and a correction.
2. **Smallest adaptation.** The loop reads the failed `output.contains` judges as missing facts. The selector picks `memory/prompt/policy`, the cheapest rung, and the line prints its reason.
3. **Loop 1, shipping.** The loop curates the five shipping rows into a cohort and holds two out. It trains a candidate on the other three.
4. **Loop 1 gate.** The base model and the candidate answer the held-out questions. The candidate wins. The loop then replays an older task: the desk must still name its support team. It does, so loop 1 is **promoted**.
5. **Loop 2, refunds.** The five refund rows go through the same steps, on top of loop 1's model.
6. **Loop 2 gate.** The candidate wins on its own held-out refund questions, so the held-out gate says promote. The replay asks loop 1's held-out shipping questions again. The candidate fails them, so the loop **refuses** it: forgetting caught by replay.
7. **Loop 3.** The same refund evidence comes in again on the same model. The loop finds the archived refusal and skips it without training or calling the model. Loop 1's model stays in service.

The last line prints how many model calls the run made. The run stops at 300 calls.

## What a candidate is here

`EchoOmegaTrainer` trains no weights. It names a candidate after a fingerprint of its training file. In this demo, a candidate is the same provider model with the lessons from its own training file added to the desk's instructions. That is the `memory/prompt/policy` rung the selector picked. Each candidate gets only its own training file, not the lessons of the model it was built on. That is why loop 2's candidate forgets the shipping answers. The forgetting is set up on purpose, so the replay gate has something to catch.

## Commands

From the repository root, after `pnpm install` and `pnpm --filter '@omega/core...' -r --sort build`:

```sh
# No key, no network: replays the replies recorded from the live run.
node --import tsx examples/demos/rsi-f/demo.ts --replay

# The test: runs --replay end to end and checks every step (also: pnpm test:demo-rsi-f).
node --import tsx --test examples/demos/rsi-f/demo.test.ts

# Live, on a real model (set the variables below first).
node --import tsx examples/demos/rsi-f/demo.ts --live

# One command: install, build, live run, fixture, replay test, then the cast, a GIF and an MP4.
sh examples/demos/rsi-f/record.sh <out-dir>
```

`--live` picks its provider from the environment. It does not print or write a value.

| Route | Variables | Provider in `@omega/core` |
| --- | --- | --- |
| OpenAI-compatible Chat Completions, used when `OMEGA_MODEL_BASE_URL` is set | `OMEGA_MODEL_BASE_URL`: the API root, such as `https://host/v1`. `OMEGA_MODEL`: the model id, such as `deepseek/deepseek-v4.1-flash-1017`. `OMEGA_MODEL_API_KEY`: the bearer token, optional for a local server. | `gatewayModel()` |
| Anthropic Messages, otherwise | `ANTHROPIC_BASE_URL`: the API origin, such as a local gateway (the provider adds `/v1/messages`). `ANTHROPIC_API_KEY`: its key. The model is `claude-sonnet-5-5`. | `AnthropicMessagesProvider` |

With neither set, `--live` stops before any call and names the variables it needs.

A `--live` run rewrites `fixtures/live-run.json` with the replies it got, in order, in the wire format of the route it took. The fixture names that route and the model, and `--replay` builds the same provider from it. Request headers are not recorded. Each exchange is stored under the provider's path on a placeholder host, not the address you set. A run where a step fails, a call errors, or a call answers with a non-2xx status writes no fixture, and its last line says so. `--replay` and the test read that file. Without it, the test fails and says to run `--live` first.

`record.sh` needs `node` 22, `pnpm`, `asciinema`, `agg` and `ffmpeg` on `PATH`. Set `AGG_FONT_DIR` to a folder with a monospace font if the system has none. Set the variables in your shell first, for example by sourcing a file that is not part of the recording. The cast holds only the terminal output, plus `SHELL` and `TERM`.

## Limits

- **No weights are trained.** The trainer is `EchoOmegaTrainer`. The candidate is a prompt change on the same provider model. A fine-tune trainer, such as `OpenAiFineTuneTrainer`, plugs into the same loop, but this demo does not run one.
- **A person writes the answers.** The correct answers come from the eval suite, which a person wrote. The shipped `createLearningExperiencesFromEvalRunRecord` writes a correction that names only the failed judge ("Output contained 0/1 expected text fragment(s)"), and a model cannot learn the answer from that. So the demo builds each experience the way the docs' smallest example does, with the suite's expected text as the correction.
- **A person adopts the model.** The loop returns a record. Nothing deploys a promoted candidate. The demo only keeps loop 1's candidate as the model for loop 2.
- **The forgetting is staged.** Loop 2's candidate forgets because the demo builds each candidate from its own training file only. It shows that the replay gate catches a regression. It does not show that real training forgets.
- **Live and replay.** The model's answers in `--replay` and in the test are the ones recorded from one `--live` run. They are not new answers. The loop, the split, the gates and the stores run for real in both modes.
- **Small and scripted.** Ten questions, two facts, one older task, and a substring check as the grader. This is a walk-through of the loop's gates, not a benchmark, and it makes no claim about model quality.

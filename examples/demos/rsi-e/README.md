# RSI demo e: the agent writes and tests its own tool

A support agent must say whether an order can still be refunded. It can look up an order, but it
has no tool that does the date math, and its instructions say not to do that math in its head.
The demo uses the tool forge that `@omega/core` already ships
([Tool forge](../../../docs/public-docs/components/tool-forge.md),
[Tool forge options](../../../docs/public-docs/components/tool-forge-options.md)). It adds no
product code.

## What it shows

Each step prints one line, ending in `[PASS]` or `[FAIL]`.

| Step | What happens |
| --- | --- |
| a | Without the forge, the agent answers 4 refund questions. It has no tool for the date math and may not do it in its head, so it should not answer them right. The line gives the count. |
| b | With the forge, the agent calls `forge_tool`. A model writes the tool's code, its tests and its input schema. The forge runs the tests in a sandbox (`node` subprocesses, without this process's environment) and prints pass or fail for each round. |
| c | A control first: the accepted code, forged again with its own tests, is adopted. Then the demo breaks the code (for example, 29 days instead of 30) and forges it again with the same tests. The tests fail, so the forge refuses the broken draft. |
| d | The accepted tool is registered. The agent answers the same 4 questions again. An answer counts only if it is right and the agent called the new tool for it. |
| e | The review gate asks twice. First, before the forge writes any code (`forge_tool` needs approval). Second, before each call of the new tool; the request shows its risk (`high`) and the SHA-256 of its code. A scripted reviewer stands in for the person: it prints what it was shown, checks that the hash is the hash of the code that passed its tests, and approves. |

The policy: a refund is allowed through the end of the 30th calendar day after delivery. If that day is a
Saturday or Sunday, the window ends on the following Monday. "Today" is fixed at 2026-11-28.

## Commands

One command does the live demo: it builds, runs `--live` while asciinema records it, saves the
replies as the replay fixture, runs the replay test, and renders the GIF and MP4.

```sh
# The route comes from the environment, by variable name (the values are not printed):
#   OpenAI-compatible Chat Completions: OMEGA_MODEL_BASE_URL, OMEGA_MODEL (model id), OMEGA_MODEL_API_KEY
#   or Anthropic Messages:             ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY (model claude-sonnet-5-5)
examples/demos/rsi-e/record.sh <out dir>                       # picks openai-compatible when OMEGA_MODEL_BASE_URL is set
examples/demos/rsi-e/record.sh <out dir> --provider=anthropic  # or name the route
```

It needs Node 22, pnpm, python3, curl, `asciinema`, `agg` and `ffmpeg`. It does not use system
fonts: it downloads DejaVu Sans Mono 2.37 once, checks the archive's sha256, and keeps the font in
`RSI_DEMO_E_TOOLS` (default `~/.cache/omega-rsi-demo-e`); `AGG_FONT_DIR` can point at a directory
that already holds `DejaVuSansMono*.ttf`. It writes `fixtures/live-run.json` and `demo.cast` here
(commit both), and the GIF, MP4 and logs to `<out dir>`.

The steps on their own, from the repository root, after `pnpm install` and
`pnpm --filter '@omega/core...' -r --sort build`:

```sh
. examples/demos/rsi-e/live-env.sh                      # checks the route variables by name
node --import tsx examples/demos/rsi-e/demo.ts --live   # [--provider=anthropic|openai-compatible]
node --import tsx examples/demos/rsi-e/demo.ts --replay # the captured replies; no key, no network

# The replay test. packages/core/vitest.config.ts includes it, so `pnpm --filter @omega/core test` runs it too.
pnpm test:demo-rsi-e
```

The OpenAI-compatible route uses `gatewayModel()` from `@omega/core`, which reads the
`OMEGA_MODEL_*` variables. The Anthropic route uses `AnthropicMessagesProvider` with `baseUrl` and
the key from the environment. One model plays the support agent and the tool writer. `--live`
counts model calls, stops after 300, and prints the count at the end. It saves every reply, in the
route's wire format, to `fixtures/live-run.json`, keeping only what the replay needs: message text,
tool calls, finish reasons and token counts. Reasoning text, provider metadata, response ids and
costs are dropped before the file is written. A run that stops early saves what it captured to
`fixtures/live-run.stopped.json` instead. `--replay` reads the fixture and builds the same route.

## Files

- `demo.ts`: the demo. `runDemo("live" | "replay")` returns each step's outcome.
- `demo.test.ts`: runs `--replay` end to end and checks every step. Without the fixture, its first
  test fails and the replay tests are skipped.
- `fixtures/live-run.json`: the replies captured from a live run (written by `record.sh`).
- `demo.cast`: the asciinema recording of that live run (written by `record.sh`).
- `live-env.sh`, `record.sh`: the route check and the one-command recording.

## Limits

- The reviewer in step e is a script that approves every request whose code hash matches the tested
  code. In a real deployment a person answers these requests
  (see [Approvals](../../../docs/public-docs/components/approvals-and-hitl.md)). The request shows the
  capability, the reason, the tool's risk and the code's SHA-256. It does not carry the code itself.
  The code is in the forge's result (`result.rounds[].code`) and, with a store, in the saved record;
  the demo prints its hash and line count, not the code.
- Step c breaks the code with a fixed text change. The model did not write the broken draft.
- Step a shows the gap because the instructions forbid date math without a tool. It does not
  measure how well the model does date math on its own. It passes when fewer than 4 answers are
  right.
- The checker in the demo (`expectedAnswer`) computes the right answer to score the agent. The
  agent does not see it.
- `--replay` repeats one captured run. A new live run can differ: the model may name the tool
  differently, write other tests, need more forge rounds, or fail a step.
- The committed `fixtures/live-run.json` and `demo.cast` come from one `record.sh` run on the
  OpenAI-compatible route with `deepseek/deepseek-v4.1-flash-1017` (25 model calls, 5/5 steps
  passed). The GIF and MP4 of that run are not committed. The replay test checks that run only; it
  says nothing about other models or other runs.
- The demo's provider has no retry. A refused request (429, 529) stops the live run; run it again.
- The forge's sandbox here is `LocalSandbox`. It runs the tool as a `node` subprocess without this
  process's environment, but file reads and the network stay open
  ([Tool forge limits](../../../docs/public-docs/components/tool-forge.md#limits)).
- Not shown: governed admission, tool memory across runs (the store), self-repair
  (`improve_tool`), and the `omega chat --forge-tools` terminal path.
- This is one small scripted scenario with 4 questions. It is not a benchmark.

# An agent with gated change proposals: the code of the showcase

The code of [An agent with gated change proposals](../../../../docs/public-docs/showcases/self-improving-agent.md).
A latency analyst answers on-call questions with its organs on, forges a percentile tool it lacks,
and records every run. Between two weeks, a learning loop reads the traces, proposes changes to the
analyst's spec, and keeps only the change that wins on held-out questions and passes the promotion
rules. The second week rebuilds everything from the same files, as a restarted service would.

| File | What it holds |
| --- | --- |
| `world.ts` | The metrics API (`fetch_latency`), its samples, the runbook, and the p95 the check computes |
| `analyst.ts` | The analyst, the tool writer and the confidence judge; the organs, the forge approval policy and the completion check |
| `tool-memory.ts` | Tool memory on disk: versioned tools, their health, governed admission and the promotion ledger |
| `week.ts` | One week of questions, one app per question, with shared memory, tool skill and forge |
| `learn.ts` | The trend, the signals and one proposal per kind of change the team allows |
| `held-out.ts` | The held-out questions, the pass rule, and the candidate spec a proposal would produce |
| `gate.ts` | The adaptation gate and the promotion rules, and the ledger entry for each decision |
| `scenario.ts` | Both weeks end to end; run it directly for a live run |
| `live-model.ts` | The provider a live run uses, from `OMEGA_LIVE_MODEL` |

The rest is test plumbing: `scripted-model.ts` plays the three agents in CI, `report.ts` and
`trace.ts` turn a run into the lines the page shows, `show.ts` prints each output block, and
`self-improving-agent.test.ts` checks everything with no key and no network.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only showcases/self-improving-agent   # every test, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/showcases/self-improving-agent/show.ts compare   # also: week1, learn, gate, week2, trace
OMEGA_LIVE_MODEL=openai:gpt-4o-mini OPENAI_API_KEY=... \
  node --import tsx examples/docs/showcases/self-improving-agent/scenario.ts   # a real model
```

A live run calls the vendor and bills your account. The scripted run makes 66 model calls, 39 of
them for the held-out suite; a live model takes its own path, so its count differs. A live run
leaves tool memory and the promotion ledger in a temporary directory and prints where.

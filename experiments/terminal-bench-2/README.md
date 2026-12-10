# Terminal-Bench 2

This experiment owns Omega's official external-grader terminal-agent campaign path. Reusable runtime,
verification, campaign, and receipt code lives in `packages/`; generated jobs, task workspaces, model
traces, and private grader artifacts stay under `.omega/experiments/` and are never committed.

## Maintained path

- Agent bridge: `examples/omega-tb-bridge.mjs`
- Official Harbor adapter: `examples/terminal-bench/omega_tb_agent.py`
- Campaign plan and scale ladder: `packages/bench/src/official-campaign-plan.ts` and
  `packages/bench/src/official-campaign-stages.ts`
- Resumable Harbor execution: `packages/bench/src/official-campaign-harbor.ts`
- Strict-parity receipts: `packages/bench/src/official-campaign-receipt.ts`
- CLI OAuth boundary: `packages/cli/src/bench-official-campaign-command.ts`

The bridge runs the same `alpha-parity-v1` agent composition used by the release TUI path. Benchmark
adapters may change the system instruction and sandbox transport, but they may not add hidden solver
organs, retries, relays, replay, RSI, or runtime caps while claiming exact parity.

## Private-alpha evidence

The redacted [stage-1 receipt](evidence/2026-07-19-private-alpha-stage1.json) records one pinned
`headless-terminal` trial on `terminal-bench@2.0`:

- official Harbor reward: `1.0`;
- official grader trials: `1/1`, resolved: `1/1`;
- strict agent parity and exact parity proof: passed;
- shared fingerprint: `92f7936f4e6c21147b907dd04c80148d4ca7db92e6efc56afcbdb520e86ab08e`;
- token, turn, and cost caps: absent;
- model route: `gpt-5.6-terra` through account-bound OpenAI OAuth, with credential values omitted.

This records one task passing in one stage-1 run. It is not a 10K result, leaderboard submission,
broad Terminal-Bench score, or general superiority claim. Stages 10, 100, 1,000, and 10,000 remain
locked behind accepted receipts from each preceding stage.

The retained run's historical actual root is `.omega/experiments/official-campaign-20260719-r2/`.
It predates the manifest-consistent layout; do not rewrite that provenance as though the run occurred
elsewhere. New campaigns use `.omega/experiments/terminal-bench-2/${CAMPAIGN}/`.

## Run policy

1. Build the agent harness, benchmark package, and CLI.
2. Produce a live-provider TUI parity receipt with the same shared fingerprint.
3. Create a pinned official manifest and exact-parity proof.
4. Dry-run the campaign first.
5. Execute only with explicit `--execute`; OAuth values are loaded from Omega Connect and inherited by
   Harbor without entering argv, manifests, logs, or receipts.
6. Promote only an independently graded, strict-parity campaign receipt.

```bash
pnpm --filter @omega/agent-harness build
pnpm --filter @omega/bench build
pnpm --filter @omega/cli build

CAMPAIGN=official-campaign-YYYYMMDD

node packages/cli/dist/index.js bench official-campaign run \
  --plan ".omega/experiments/terminal-bench-2/${CAMPAIGN}/plan.json" \
  --parity-proof ".omega/experiments/terminal-bench-2/${CAMPAIGN}/parity.json"

node packages/cli/dist/index.js bench official-campaign run \
  --plan ".omega/experiments/terminal-bench-2/${CAMPAIGN}/plan.json" \
  --parity-proof ".omega/experiments/terminal-bench-2/${CAMPAIGN}/parity.json" \
  --execute \
  --state ".omega/experiments/terminal-bench-2/${CAMPAIGN}/state.json" \
  --receipt-out ".omega/experiments/terminal-bench-2/${CAMPAIGN}/receipt.json" \
  --omega-codex-oauth
```

The campaign state store is resumable and lease-protected. Completed jobs with ungraded provider
transport failures or invalid strict-parity evidence are archived before a fresh pinned retry.
Unfinished jobs fail closed unless the operator has confirmed the prior Harbor owner is dead and reruns
with `--resume-dead-owner`; that path uses `harbor job resume --job-path` and does not create a second job
directory for the interrupted trial.

## Integrity invariants

- The agent and bridge never inspect, execute, modify, or infer from protected grader files.
- The official grader's reward is authoritative; model and bridge self-reports are not grades.
- A completed process without imported official evidence is not a pass.
- A grader pass without a matching strict agent-parity receipt is not campaign completion.
- Credentials, private prompts, hidden grader content, and task-generated code are not tracked.
- `harbor upload`, public sharing, and leaderboard submission require explicit owner approval.

## Legacy lab

`examples/omega-tb-bridge2-sv.mjs` and `experiments/terminal-bench-2/scripts/` retain the earlier
component A/B harness. Their historical flags and old 54/89 baseline are not current release evidence.
Use them only for controlled component experiments; use the maintained official campaign path above for
release gates and scale-ladder receipts.

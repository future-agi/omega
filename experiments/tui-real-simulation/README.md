# TUI real simulation

## Purpose

Evaluate the terminal agent's problem-solving flow, tool use, PTY behavior,
interrupts, approvals, resumability, and visible UX against pinned executable
corpora and provider-aware scenarios.

## Status and claim

- Status: active.
- Allowed claim: the named deterministic or live scenario passed only when its
  provenance and grader receipt are retained.
- Non-claim: fixture success is not provider quality, and a narrow provider canary
  is not a benchmark campaign.

The executable harness remains under `packages/cli/scripts/tui-e2e/`; the pinned
corpus and evidence manifest remain under `bench/harnesses/tui-real-simulation/`
because tests consume those paths. Generated PTY transcripts, virtualenvs, and run
state belong under `.omega/experiments/tui-real-simulation/`. The harness and
campaign scripts use that ignored root by default. Set `TUI_SIM_OUTPUT_ROOT` to
move all generated output, or use `TUI_SIM_RUNS_DIR`,
`TUI_SIM_WORKSPACE_DIR`, and `CAMPAIGN_RUNS_DIR` for narrower overrides.

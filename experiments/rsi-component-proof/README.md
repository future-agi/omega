# RSI component proof

## Purpose

Verify that RSI organs are exported, wired, self-tested, activated through the
runtime where claimed, and kept separate from mutable benchmark state.

## Status and claim

- Status: active.
- Allowed claim: a generated report describes source wiring and any runtime
  evidence present in the configured proof directory at check time.
- Non-claim: source presence or a selftest does not prove live autonomous
  improvement, benchmark gain, safe promotion, or useful branch selection.

The proof matrix and organ checks remain under `scripts/`; reusable components,
runtime code, and portable adapters remain under `rsi/`. Generated CSVs, brains,
ledgers, provider traces, and benchmark outputs default to
`.omega/experiments/rsi-component-proof/` and are not tracked. Set
`OMEGA_RSI_PROOF_ROOT` to use another output root.

Generate the source inventory and no-evidence-safe runtime reports with:

```sh
node scripts/check-rsi-component-proof-matrix.mjs --write
node scripts/check-rsi-organ-proof-coverage.mjs --write
node scripts/check-rsi-organ-activation-proof.mjs --write
node scripts/check-rsi-benchmark-quality-proof.mjs --write
node scripts/check-rsi-hard-probe-gap-plan.mjs --write
node scripts/run-rsi-hard-probe.mjs --dry-run
```

Use `--strict-runtime` on checks that support it when absence of current runtime
evidence should fail the command. None of these commands creates benchmark
evidence from source presence or a planned probe.

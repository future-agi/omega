# Omega Agent Harness OS - Quickstart

The smallest runnable proof that the harness OS is a framework, not a parts bin.
It boots the composed runtime with `createHarnessOs` and drives one governed loop
end to end against reality.

## What it does

1. Boots `createHarnessOs({ rootDir })` - the composed runtime (reality harness,
   promotion kernel, process kernel, memory log, artifact FS, sandbox, society,
   realtime, and OS-plane suppliers).
2. Spawns and starts an agent **process**.
3. Opens a governed **sandbox** workspace.
4. Runs **real work**: a command that writes a file.
5. Stores the output in the content-addressed **artifact FS**.
6. **Verifies** the work by fresh execution via the reality harness command
   oracle - a `strong` ground-truth receipt.
7. **Promotes** on that receipt through the one promotion kernel.
8. Appends a memory event and **promotes it to durable** with the sanctioned
   decision.
9. Records **spend** and **stops** the process.
10. Prints the receipt chain and the live OS-plane summaries.

Every success is receipt-backed. If the work had not actually executed, the
receipt would not be `passed`, the promotion would fail closed, and the memory
event would stay `unverified`.

## Run it

```sh
# from the repo root after pnpm install --frozen-lockfile, build core and its dependencies:
pnpm --filter '@omega/core...' build

# then run the quickstart with plain node against the built dist:
node examples/harness-os-quickstart/index.mjs
```

Expected: a step-by-step log, a receipt chain, and a final `SEEDED: ...` (exit 0).
With no argument the script uses a throwaway temp directory and cleans it up.

## Prove crash survival (hard death, then recover)

The runtime is durable-first: given a persistent `rootDir` it persists every state
change synchronously and rehydrates on the next boot. Run the SAME command twice
against the same directory - the second run is a brand-new OS process (a real hard
death between them, not a fresh in-process object):

```sh
ROOT=$(mktemp -d)
node examples/harness-os-quickstart/index.mjs "$ROOT"   # run 1: SEEDS durable state, leaves a process running
node examples/harness-os-quickstart/index.mjs "$ROOT"   # run 2: fresh process, REHYDRATES and verifies recovery
```

Run 2 prints `RECOVERED: ...` after confirming the process table (with event
history and spend), the durable memory tier, the artifacts (verified by hash), and
the promotion decisions log all survived. On disk under `$ROOT` you will find
`process/kernel.snapshot.json`, `memory/events.jsonl`, `promotion/decisions.jsonl`,
and the content-addressed `artifacts/` store.

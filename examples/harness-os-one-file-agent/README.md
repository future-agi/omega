# One-file agent (Harness SDK DX proof)

A complete, governed Omega agent in one file, written against the `define*` SDK
(`packages/core/src/harness-os-sdk.ts`) over the durable harness runtime.

The agent boots a harness, does real sandboxed work, stores a content-addressed
artifact, records scoped memory + budgeted spend, and verifies its output against
reality - and the harness promotes the verified receipt through the same
governed, fail-closed path the raw runtime uses. No kernel wiring by hand.

## Run

```bash
pnpm --filter '@omega/core...' build  # core and dependency dist, after pnpm install --frozen-lockfile
node examples/harness-os-one-file-agent/index.mjs
```

## Expected output

```text
[boot]  harness "one-file-demo" up; durable=true
[agent reporter agent_process_...] stored artifact sha256-...
[agent] main returned {"artifactId":"sha256-...","verified":"passed"}
[verify] receipt=passed tier=strong
[promote] decision=promote (recorded to the durable ledger)
[process] reporter -> stopped; spend=$0.02

OK: a governed, verified, promoted agent in one file.
```

## Why it's the DX proof

The raw runtime quickstart (`examples/harness-os-quickstart/index.mjs`) assembles
the same governed loop by hand - process spawn, sandbox workspace, a
`GroundTruthContract`, the subject metadata the command oracle reads,
`reality.verify`, a second contract, `promotion.decide`, a memory event - about
**47 lines of body**. Here the agent body is **~10 lines**; the whole runnable
file is ~43 meaningful lines. Same governance, same receipts, a fraction of the
surface. `handle.os` remains the raw runtime for anything the SDK does not cover.

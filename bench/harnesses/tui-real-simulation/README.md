# TUI PTY Simulation Harness

This directory retains the reusable PTY-level simulation harness for Omega's
terminal UI. The experiment status and evidence policy are tracked in
[`../../../experiments/tui-real-simulation/README.md`](../../../experiments/tui-real-simulation/README.md).

## What is retained

The [`pty-harness/`](pty-harness/) package contains:

- PTY capture, screen reconstruction, timeline, and exact-output utilities;
- task and cycle runners with isolated workspaces and provenance receipts;
- corpus builders and pinned source locks for supported benchmark families;
- deterministic evaluators, fixtures, and integration-specific notes;
- a durable campaign ledger and generic worker for resumable local batches; and
- local evidence-manifest generation with public-artifact redaction checks.

The smaller CLI-focused driver remains under
[`packages/cli/scripts/tui-e2e/`](../../../packages/cli/scripts/tui-e2e/).

## Install and test

Use Node.js 22 or newer. The harness has its own lockfile:

```sh
cd bench/harnesses/tui-real-simulation/pty-harness
npm ci
npm test
```

Focused commands are exposed in `pty-harness/package.json`, including
`npm run preflight`, `npm run cycle`, `npm run report`, and `npm run snapshot`.
Live commands require the selected backend, model credentials, benchmark data,
and any container services named by the relevant `INTEGRATION-*.md` file.

## Resumable corpus coordination

`omega bench tui-corpus` coordinates a large immutable JSON corpus through an
explicit external worker. Its SQLite ledger is a local, single-host coordination
boundary; use `--worker-index` and `--worker-count` to partition that ledger
across local worker processes. Each invocation snapshots currently eligible
tasks, claims each task at most once for that invocation, renews live leases, and
retains verified evidence in a content-addressed directory next to the database.

```sh
omega bench tui-corpus run \
  --corpus corpus-10k.json \
  --db .omega/tui-corpus.sqlite \
  --worker-index 0 --worker-count 4 \
  -- external-worker --worker-options

omega bench tui-corpus status \
  --corpus corpus-10k.json \
  --db .omega/tui-corpus.sqlite
```

The worker receives one `omega-tui-campaign-task/v1` JSON object on standard
input and emits its result as the final non-empty standard-output line. Delivery
is at least once across crashes, so workers must use the supplied material-hash
idempotency key for external effects. `blocked_setup` remains incomplete; after
fixing setup, rerun with `--retry-blocked`. A zero shard-worker exit means its
assigned shard is complete, while the JSON summary still reports global campaign
state.

This coordinator does not supply an agent, model, environment, evaluator, or
grader. A 10,000-task ledger stress pass proves only coordination behavior, not
10,000 provider-backed benchmark runs or task quality.

## Local output

Generated corpora, workspaces, transcripts, screenshots, reports, databases, and
manifests are not source. Cycle and report entry points default to:

```text
.omega/experiments/tui-real-simulation/
```

Set `TUI_SIM_OUTPUT_ROOT` to relocate the complete output tree. Narrower runner
options can select a corpus, runs directory, label, seed, and backend. Low-level
capture commands accept an explicit output path and may default to the operating
system's temporary directory. Keep model credentials in the environment and review
a backend's network and cost behavior before starting a live run.

No generated evidence manifest or sustained local campaign result is committed in
this directory. A benchmark or provider claim requires separately reviewed,
redacted evidence listed by the experiment manifest.

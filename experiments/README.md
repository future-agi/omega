# Omega experiments

This directory is the canonical catalog for experiments run against Omega. It
separates four things that were previously mixed together:

1. **Definition** - the question, status, owner, runner, grader, and acceptance
   rule recorded here.
2. **Reusable source** - framework and harness code under `packages/`, `rsi/`,
   `examples/`, or the retained TUI PTY harness under `docs/programs/`.
3. **Local output** - generated runs, caches, reports, screenshots, databases,
   and model traces under `.omega/experiments/<experiment-id>/`. These are never
   committed.
4. **Curated evidence** - a small, redacted, immutable repository file explicitly
   listed by the experiment manifest. An empty evidence list means no result is
   published.

Keeping source in its owning package avoids breaking imports just to make the
folder tree look tidy. Every experiment is still discoverable from this catalog.

## Catalog

| Experiment | Status | Evidence class | Current claim |
| --- | --- | --- | --- |
| [Terminal-Bench 2](terminal-bench-2/) | Active | External benchmark | One private-alpha stage-1 official grade is retained; no broad or 10K score is claimed. |
| [Self-improvement fixture](self-improvement-fixture/) | Fixture | Deterministic fixture | Proves import and release-gate plumbing, not model improvement. |
| [TUI real simulation](tui-real-simulation/) | Active | System simulation | Exercises terminal-agent UX and control contracts; provider quality is a separate gate. |
| [RSI lineage consolidation](rsi-lineage/) | Completed | Lineage experiment | Records a bounded patch/tree audit; generated runtime state is excluded. |
| [RSI component proof](rsi-component-proof/) | Active | Adapter lab | Components and adapters have executable checks; no broad benchmark score is claimed. |
| [RSI G1 entry](rsi-g1-entry/) | Planned | Adapter lab | Designed, not run: a headless per-generation loop on a learned text block; supports no claim. |
| [LangGraph head-to-head](head-to-head-langgraph/) | Archived | Adapter lab | A dated comparison harness is retained; it is not a current superiority claim. |
| [Omega universal-agent lab](omega-universal-agent/) | Archived | Adapter lab | The historical experiment index remains without generated run artifacts. |
| [Work-agent evals](work-agent-evals/) | Active | Adapter lab | Reusable scoring contracts exist; campaign results must be recorded separately. |

## Output policy

- Default output root: `.omega/experiments/<experiment-id>/<run-id>/`.
- Do not commit raw prompts, provider responses, browser captures, run databases,
  virtual environments, Python caches, generated reports, mutable RSI state, raw
  candidate patches, or task-workspace code emitted by an agent or society.
- Small deterministic fixtures may remain near tests when tests read them directly.
- Promote only reviewed evidence. Redact secrets and personal paths, include the
  source revision and command, hash retained artifacts, state the narrow claim,
  and list each retained file in the experiment manifest.
- A plan, dry run, deterministic fixture, simulation, live-provider run, browser
  run, external grader, and microVM run are different evidence classes.

`pnpm check:repository-hygiene` validates manifests and rejects generated state
even if it was force-added despite `.gitignore`.

## Add an experiment

1. Read [POLICY.md](POLICY.md), then copy [TEMPLATE.md](TEMPLATE.md) into
   `experiments/<experiment-id>/README.md`.
2. Add `experiments/<experiment-id>/manifest.json` using the contract below.
3. Point `entrypoints` at real source and `evidence` at retained repository files.
4. Write generated output below `.omega/experiments/<experiment-id>/`.
5. Add one row to the catalog and run `pnpm check:repository-hygiene`.

Do not create a new branch merely to retain a run. Use a short-lived branch while
developing source, then retain a promoted experiment with a tag and manifest.

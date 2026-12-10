# INTEGRATION — zclawbench (STUB family: harness unreleased as of 2026-07-12)

Status: **BLOCKED — inventory-only family.** The builder emits 116 grounded, deterministic
records, all `runnable:false`. Nothing in this family may be dispatched or graded until the
official harness ships (see "Release-status verdict" below and
`source-locks/zclawbench.lock.json` → `source.availability`).

Retained files:

- `pty-harness/zclawbench-corpus.mjs` — builder; exports `buildZclawbenchTasks`
- `pty-harness/zclawbench-corpus.test.mjs` — 11 tests, all passing (`node --test`)
- `pty-harness/source-locks/zclawbench.lock.json` — pinned revision + sha256 + availability verdict

Builder output (verified 2026-07-12, offline from pinned cache):
`116 records, 0 runnable`, corpus sha256 `a28c1a58bde3b4bc286cbec7a4f3f1e06e90a6637244f178a516315b946a9206`.

## Release-status verdict (web-verified 2026-07-12)

- Dataset `zai-org/ZClawBench` (HF, MIT, ungated), pinned revision
  `1827e7630e3650c27bc0189e099490824a05ce0a`: **trajectories only** — 696 rows of
  `{task_id, trajectory, model_name, task_category}` = 116 tasks x 6 models of per-model run
  logs. Canonical task instructions, environment scaffolding (skills/mock services the prompts
  reference), per-task checklists, and verification scripts are **not published**. First-user
  instruction text drifts across models (80/116 tasks), so no canonical prompt is recoverable.
- Harness/evaluator: **unreleased.** Dataset card: "We are currently preparing the code for
  open-source release, including decoupling it from our internal framework, and expect to
  release it soon." GitHub repo search for `ZClawBench` returns 0 results (2026-07-12).
- Official scoring: three-tier — script-based verification (scripts unreleased) + agentic
  point-wise **LLM-judge** + agentic pair-wise **LLM-judge**. Only a future tier-1 script
  subset could ever satisfy the deterministic-grading bar.

Because no oracle material exists, records carry no reference answers at all — the `oracle`
block is a marker (`available:false`, `redacted:true`) plus a grounding hash over the sorted
instruction-variant set (hash only; never text). There is nothing to leak and no smoke to run;
a grading smoke is impossible by construction and was not faked.

## 1) build-corpus-10k.mjs — import + call

```js
import { buildZclawbenchTasks } from "./pty-harness/zclawbench-corpus.mjs";
```

Where families are assembled, add:

```js
// ZClawBench — STUB family, all records runnable:false (harness unreleased 2026-07-12).
// Included as pinned inventory only; select-batch excludes it from runnable selection.
const zclawbenchTasks = await buildZclawbenchTasks();
records.push(...zclawbenchTasks);
```

Notes for the integrator:
- `buildZclawbenchTasks()` reads `pty-harness/source-locks/zclawbench.lock.json` and the shared
  cache dir (`~/.cache/omega/tui-real-simulation/`, override `TUI_SIM_CORPUS_CACHE`). Pass
  `{ offline: true }` for reproducible builds once the cache is warm (it is warm on this
  machine: parquet + 7 rows-pages are cached and sha-verified).
- Records use the generic material-fingerprint projection; all 116 fingerprints are unique
  (grounded per-task variant hash inside `oracle`), so the 10k content audit passes unchanged.
- If the operator prefers the corpus to contain **zero** unrunnable records, the alternative is
  to NOT register this family in build-corpus-10k.mjs and keep it lock+builder-only until the
  unblock condition; both options are honest — pick one policy for all stub families.

## 2) batch-drive.mjs — oracle chain + provisioning

**Do not add a scoring branch.** There is no official evaluator to call, and any substitute
would be a fabricated grade. Add a refusal guard ahead of the family oracle chain (mirroring
the shape of the existing family branches, but terminal):

```js
if (task?.family === "zclawbench") {
  // Stub family: official evaluator unreleased as of 2026-07-12 (see
  // pty-harness/source-locks/zclawbench.lock.json). Refuse loudly rather than
  // silently scoring 0 or fabricating a pass.
  throw new Error(
    `zclawbench task ${task.id} is not gradeable: ${task.runnableReason ?? "official evaluator unreleased"}`,
  );
}
```

No provisioning is added either — the tasks require unreleased environment scaffolding
(custom skills + local mock services referenced by the prompts).

When the official repo ships (unblock condition in the lock): replace the stub emission in
`zclawbench-corpus.mjs` with a real adapter (canonical instructions into `turns`, tier-1 script
verifiers into an operator-side `zclawbench.verification` block), add
`zclawbench-environment.mjs` (provision + `evaluateZclawbenchEnvironment` returning
`{ kind: "zclawbench-official-checklist/v1", required: true, pass, evidence: { referenceValuesRedacted: true } }`
per the terminal-bench template), flip only the script-verified subset to `runnable:true`, and
swap this guard for the real branch. Judge-only tasks stay `runnable:false`.

## 3) select-batch.mjs — gradeability predicate

Add next to `sweBenchTaskIsGradeable` / `terminalBenchTaskIsRunnable`:

```js
/**
 * ZClawBench is a stub family: the official harness/evaluator is unreleased
 * (source-locks/zclawbench.lock.json), so every corpus record ships
 * runnable:false and must never enter graded selection.
 */
function zclawbenchTaskIsRunnable(task) {
  if (String(task?.family ?? "") !== "zclawbench") return true;
  return task?.runnable === true;
}
```

And in the `eligibleTasks` filter, alongside the existing runnable checks:

```js
if (requireRunnable && !zclawbenchTaskIsRunnable(task)) return false;
```

This exact predicate is replicated and asserted against every emitted record in
`zclawbench-corpus.test.mjs` (all 116 records excluded).

## 4) corpus-sources.lock.json — fragment

Add under `sources` (pointer style — the authoritative pin lives in the family lock):

```json
"zclawbench": {
  "dataset": "zai-org/ZClawBench",
  "revision": "1827e7630e3650c27bc0189e099490824a05ce0a",
  "url": "https://huggingface.co/datasets/zai-org/ZClawBench",
  "records": 116,
  "runnableRecords": 0,
  "runtime": null,
  "sourceLock": "pty-harness/source-locks/zclawbench.lock.json",
  "status": "harness-unreleased-judge-heavy (checked 2026-07-12); all records runnable:false"
}
```

## Verification commands

```sh
cd bench/harnesses/tui-real-simulation/pty-harness
node --check zclawbench-corpus.mjs
node --test zclawbench-corpus.test.mjs   # 11/11 pass (includes pinned real-dataset build)
node zclawbench-corpus.mjs --offline     # 116 records, 0 runnable, stable corpus sha256
```

# INTEGRATION — jobbench (STUB family: judge-only as of 2026-07-12)

Status: **BLOCKED for graded selection — inventory-only family.** The builder emits 128
grounded, deterministic records (65 main + 63 easy), all `runnable:false`. Nothing in this
family may be dispatched or graded, because JobBench's only official scorer is an
LLM-as-a-judge — there is no deterministic/programmatic checker. See "Release-status verdict"
below and `source-locks/jobbench.lock.json` → `source.availability`.

Retained files:

- `pty-harness/jobbench-corpus.mjs` — builder; exports `buildJobbenchTasks`
- `pty-harness/jobbench-corpus.test.mjs` — 10 tests, all passing (`node --test`)
- `pty-harness/source-locks/jobbench.lock.json` — pinned HF revision + parquet sha256s +
  harness commit + judge-only availability verdict

Builder output (verified 2026-07-12, offline from pinned cache):
`128 records, 0 runnable`, corpus sha256 `96ef81b83f57e1ac7e2b4fd2fd0731f31c046f8321d0b1717fcd87bafc8ea8ae`.

## Release-status verdict (web-verified 2026-07-12)

JobBench (arXiv:2605.26329, "Aligning Agent Work With Human Will") is **fully released but
judge-only** — the opposite of a gated dataset, and it still fails the deterministic-grading bar:

- **Dataset**: `JobBench/job-bench` (HF, MIT, `gated=false`), pinned revision
  `934d4c93542c24926d0957ed6feecd6bbd922c41`. Two splits — `main` (65 tasks) and `easy`
  (63 tasks) — across 35 white-collar occupations. Each row = `{task_id, occupation, task_num,
  prompt, reference_files, reference_file_urls, reference_file_hf_uris, rubric_json, task_card}`.
  `prompt`/`task_card` are the model-visible brief; `rubric_json` is the LLM-judge scoring
  rubric (embeds reference answers) and is operator-side.
- **Harness**: `Job-Bench/job-bench-eval` (GitHub, Apache-2.0), pinned commit
  `007b80648929131bd6aa8d01321360217f0f379e`. The only scorer is `eval/judge.py`: it converts
  every deliverable file to text, sends **one chat completion per rubric** to an LLM
  (default Grok `grok-4-1-fast`, OpenAI-compatible client), and the per-rubric pass/fail +
  score are the JUDGE's verdicts. `build_scorecard`/`build_reward` only aggregate; **no
  deterministic checker branch exists** (no exact-match, no unit test, no state assertion).
- **Conclusion**: the 4,631 binary criteria are anchored to deterministic numbers, but they are
  adjudicated by an LLM, not by code. Under the corpus selection filter (deterministic-local
  grading, no LLM judge), **no JobBench task has a qualifying deterministic portion.** Every
  record ships `runnable:false`.

Because grading is judge-only, records carry **no reference answers**. The answer-bearing
`rubric_json` is never emitted into any field, turn, or public artifact — only its `sha256`
is stored as an operator-side grounding hash (alongside `promptSha256`/`taskCardSha256` and
occupation/task_num/criteria counts). There is nothing to leak, and **a deterministic grading
smoke is impossible by construction and was not faked** (the only "smoke" possible for JobBench
would invoke an external paid LLM judge, which is exactly what disqualifies it).

## 1) build-corpus-10k.mjs — import + call

```js
import { buildJobbenchTasks } from "./pty-harness/jobbench-corpus.mjs";
```

Inside `buildCorpus()`, where the other families are assembled with the local `add(task)`
deduper, add:

```js
// JobBench — STUB family, all records runnable:false (judge-only 2026-07-12).
// Included as pinned inventory only; select-batch excludes it from runnable selection.
const jobbenchTasks = await buildJobbenchTasks({ offline });
for (const task of jobbenchTasks) add(task);
```

Notes for the integrator:
- `buildJobbenchTasks()` reads `pty-harness/source-locks/jobbench.lock.json` and the shared
  cache dir (`~/.cache/omega/tui-real-simulation/`, override `TUI_SIM_CORPUS_CACHE`). Pass
  `{ offline }` to inherit the builder's reproducibility flag (the cache is warm on this
  machine: both split parquets + both rows-pages are cached and sha-verified).
- All 128 records have unique material fingerprints (each `oracle.rubricSha256` plus the
  per-task placeholder prompt is distinct), so the `add()` deduper accepts all 128 and the
  10k content audit passes unchanged.
- If the corpus is capped at exactly 10k, these 128 `runnable:false` records displace 128
  `swe-bench-train` filler slots — same trade-off as the other stub families. If the operator
  prefers **zero** unrunnable records in the corpus, the alternative is to NOT register this
  family here and keep it lock+builder-only until (if ever) a deterministic checker ships.
  Both options are honest — pick one policy for all stub families (jobbench, zclawbench).

## 2) batch-drive.mjs — oracle chain + provisioning

**Do not add a scoring branch.** There is no deterministic evaluator to call, and any
substitute grader (or invoking the official LLM judge) would violate the corpus's
deterministic-grading contract. Add a refusal guard ahead of the family oracle chain
(mirroring the shape of the existing family branches, but terminal):

```js
if (task?.family === "jobbench") {
  // Stub family: JobBench grading is LLM-as-a-judge only as of 2026-07-12 (see
  // pty-harness/source-locks/jobbench.lock.json). Refuse loudly rather than
  // silently scoring 0, fabricating a pass, or calling an external LLM judge.
  throw new Error(
    `jobbench task ${task.id} is not gradeable: ${task.runnableReason ?? "official grading is LLM-as-a-judge only"}`,
  );
}
```

No provisioning is added either — a JobBench run would require staging the task's
`reference_files` workspace from HF and then an LLM judge, neither of which is a deterministic
local grader.

When (if ever) JobBench ships a deterministic/programmatic checker whose output is the accepted
score: replace the stub emission in `jobbench-corpus.mjs` with a real adapter (real `prompt`
into `turns`, `reference_files` staging into an operator-side block), add
`jobbench-environment.mjs` (provision the workspace + `evaluateJobbenchEnvironment` returning
`{ kind: "jobbench-official-...", required: true, pass, evidence: { referenceValuesRedacted: true } }`
per the terminal-bench template), flip only the deterministically-checkable subset to
`runnable:true`, and swap this guard for the real branch. Judge-only tasks stay
`runnable:false`.

## 3) select-batch.mjs — gradeability predicate

Add next to `sweBenchTaskIsGradeable` / `terminalBenchTaskIsRunnable`:

```js
/**
 * JobBench is a stub family: official grading is LLM-as-a-judge only
 * (source-locks/jobbench.lock.json), so every corpus record ships
 * runnable:false and must never enter graded selection.
 */
function jobbenchTaskIsRunnable(task) {
  if (String(task?.family ?? "") !== "jobbench") return true;
  return task?.runnable === true;
}
```

And in the `eligibleTasks` filter, alongside the existing runnable checks:

```js
if (requireRunnable && !jobbenchTaskIsRunnable(task)) return false;
```

This exact predicate is replicated and asserted against every emitted record in
`jobbench-corpus.test.mjs` (all 128 records excluded from runnable selection).

## 4) corpus-sources.lock.json — fragment

Add under `sources` (pointer style — the authoritative pin lives in the family lock):

```json
"jobbench": {
  "dataset": "JobBench/job-bench",
  "revision": "934d4c93542c24926d0957ed6feecd6bbd922c41",
  "url": "https://huggingface.co/datasets/JobBench/job-bench",
  "harness": "https://github.com/Job-Bench/job-bench-eval@007b80648929131bd6aa8d01321360217f0f379e",
  "records": 128,
  "runnableRecords": 0,
  "runtime": null,
  "sourceLock": "pty-harness/source-locks/jobbench.lock.json",
  "status": "released-judge-only (checked 2026-07-12); LLM-as-a-judge only, no deterministic checker; all records runnable:false"
}
```

## Verification commands

```sh
cd bench/harnesses/tui-real-simulation/pty-harness
node --check jobbench-corpus.mjs
node --test jobbench-corpus.test.mjs   # 10/10 pass (includes pinned real-dataset 128-record build)
node jobbench-corpus.mjs --offline     # 128 records, 0 runnable, stable corpus sha256
```

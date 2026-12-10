# INTEGRATION — mle-bench family

Family: `mle-bench` (OpenAI **MLE-Bench** — Kaggle ML-engineering).
Retained files:
- `pty-harness/mle-bench-corpus.mjs` — `buildMleBenchTasks()`, one record per pinned competition.
- `pty-harness/mle-bench-evaluator.mjs` — deterministic Kaggle medal-threshold grader.
- `pty-harness/mle-bench-evaluator.test.mjs`, `pty-harness/mle-bench-corpus.test.mjs` — 20 tests.
- `pty-harness/source-locks/mle-bench.lock.json` — pinned repo + full 82-competition inventory.

The runtime wiring spans the four shared files below.

## Feasibility verdict (read first)

Grading is **deterministic** (`submission.csv` scored by the official per-competition metric vs a
held-out answer set, then ranked into a Kaggle-progression medal tier). The gap is **compute + data**:

- **Answers** (`prepared/private/test.csv`) require a Kaggle download + `mlebench prepare -c <id>`
  (~158 GB Lite / ~3.3 TB full). Not shipped.
- **Medal leaderboards** ship as **git-LFS pointers** in the checkout — every one of the 82
  `competitions/*/leaderboard.csv` is an unmaterialized pointer (verified). Thresholds are
  unavailable until `git lfs pull`; each pointer's `oid` is pinned as `leaderboardSha256`.
- **Grading deps** (`pandas`/`numpy`/`scikit-learn`, plus `py7zr`) are **not installed** here.
- Most competitions also need a **GPU-day** (all `medium`/`high` complexity + the image/audio Lite
  competitions).

⇒ **All 82 records are `runnable:false`** with the precise unmet requirement in `runnableReason`.
The 10 CPU-friendly Lite tabular/text competitions (e.g. `random-acts-of-pizza`, 0.003 GB) are cited
as data+leaderboard-blocked only (no GPU block). Nothing is faked.

The **medal math is not blocked** and is proven byte-identical to the pinned official
`Grader.rank_score` (see the smoke section at the bottom).

---

## (1) build-corpus-10k.mjs — import + call

Add the import near the other family imports:

```js
import { buildMleBenchTasks, loadMleBenchLock } from "./pty-harness/mle-bench-corpus.mjs";
```

Add a lock key constant next to `TERMINAL_BENCH_LOCK_KEY`:

```js
const MLE_BENCH_LOCK_KEY = "mle-bench";
```

In `buildCorpus(...)`, after the Terminal-Bench block (~line 553) and before the SWE-bench fill, add
the records. MLE-Bench records are `runnable:false`, so they are inventory/coverage only — they do
**not** displace gradeable filler and must not change the gradeable-task accounting:

```js
// MLE-Bench: deterministic Kaggle medal grading, but every task is compute+data
// gated (GPU-day + Kaggle download + git-LFS leaderboards). Added as runnable:false
// inventory; select-batch excludes them from graded batches.
const mleBenchSource = lock.sources[MLE_BENCH_LOCK_KEY];
if (mleBenchSource !== undefined) {
  const mleBenchLock = loadMleBenchLock(resolve(root, mleBenchSource.lock));
  for (const task of buildMleBenchTasks(mleBenchLock, {
    checkoutRoot: resolve(root, mleBenchSource.checkout),
  })) {
    consumed.mleBench = (consumed.mleBench ?? 0) + 1;
    add(task); // dedupe by material fingerprint like every other family
  }
}
```

Notes:
- `buildMleBenchTasks(lock, { checkoutRoot })` re-verifies each leaderboard pointer's `oid` against
  the pinned `leaderboardSha256` when the checkout is present; omit `checkoutRoot` to build purely
  from the lock (no disk/network).
- Records carry `runnable: false` and `runnableReason`; `mleBench.classification.reasons[]` has the
  structured list. The material fingerprint depends only on `runtime + turns + evaluator`, so the
  classification metadata never manufactures diversity (test: *material fingerprints are unique and
  independent of the classification metadata*).

Optionally include the count in the manifest summary block (~line 615) mirroring
`TERMINAL_BENCH_LOCK_KEY`.

## (2) batch-drive.mjs — oracle-chain branch + provisioning

MLE-Bench needs no container provisioning at select time (tasks are excluded as `runnable:false`).
If an **operator** prepares data and materializes a leaderboard, add a fail-closed branch to the
oracle chain (~line 1630, after `evaluateTerminalBenchTask`, before `evaluateSWEbenchEnvironment`),
mirroring the existing chain:

```js
import {
  evaluateMleBenchSubmission,
  isMleBenchTask,
  resolveMleBenchLeaderboardCsv,
} from "./mle-bench-evaluator.mjs";
```

```js
oracle = scoreTau2TelecomFixture(fixture.fixture)
  ?? scoreWebArenaShoppingOracle(task, webArenaOracleBaseline, fixture.fixture, webArenaLease)
  ?? (task?.family === "webarena" && officialWebArenaSupport.supported
    ? evaluateWebArenaOfficialTask({ task, lease: webArenaLease, answer: finalAnswer.answer })
    : undefined)
  ?? evaluateTerminalBenchTask(task, terminalBenchEnvironment)
  ?? (isMleBenchTask(task)
    // Operator-side only: needs the prepared answers (mlebench prepare) + a
    // materialized leaderboard. evaluateMleBenchSubmission runs the OFFICIAL
    // Python grader for the score (official-cli mode) and ranks with the ported
    // medal thresholds; any missing piece returns a fail-closed pass:false with a
    // precise reason. Never fabricates a pass.
    ? evaluateMleBenchSubmission(task, {
        submissionPath: resolve(workspace, "submission.csv"),
        dataDir: process.env.TUI_SIM_MLE_BENCH_DATA_DIR, // `mlebench prepare` cache
        // leaderboard resolved+sha-verified from repo checkout or the local cache
        leaderboardPath: (() => {
          try { return resolveMleBenchLeaderboardCsv(task, { repoRoot: process.env.TUI_SIM_MLE_BENCH_REPO }).path; }
          catch { return undefined; }
        })(),
      })
    : undefined)
  ?? evaluateSWEbenchEnvironment(task, environment, { candidateArtifactPath: `${out}.candidate.patch` });
```

Extend the catch-side family guard (~line 1644) so an MLE-Bench failure still yields a
`benchmark-private-oracle/v1` fail-closed oracle:

```js
oracle = task?.family === "webarena" || isTerminalBenchTask(task) || isMleBenchTask(task)
  || /^swe-bench/i.test(String(task?.family ?? ""))
  ? { kind: "benchmark-private-oracle/v1", required: true, pass: false, error: ... }
  : undefined;
```

No lease to destroy: skip any `destroy*` in the `finally`. `evaluateMleBenchSubmission` returns the
public-safe `mle-bench-medal/v1` shape (`required:true`, `pass`, `evidence.referenceValuesRedacted`);
route it through the existing `sanitizePublicEvaluator`/`sanitizePublicResult` like the other oracles.

## (3) select-batch.mjs — gradeability predicate

Add a predicate mirroring `terminalBenchTaskIsRunnable`. Because grading needs the prepared answer
set **and** a materialized (non-LFS) leaderboard **and** the Python deps — none present by default —
this excludes every MLE-Bench record from graded batches. It stays honest: a task becomes runnable
only when an operator has actually materialized all three.

```js
import { isMleBenchTask, resolveMleBenchLeaderboardCsv } from "./mle-bench-evaluator.mjs";
```

```js
/**
 * MLE-Bench tasks are runnable only when an operator has (a) materialized the
 * medal leaderboard (non-LFS, sha-verified), (b) prepared the private answers via
 * `mlebench prepare`, and (c) has the grading deps. Records themselves declare
 * runnable:false; honor that unless the operator flips the env gate AND the
 * leaderboard resolves.
 */
function mleBenchTaskIsRunnable(task) {
  if (!isMleBenchTask(task)) return true;
  if (task?.runnable !== true && process.env.TUI_SIM_MLE_BENCH_ENABLE !== "1") return false;
  try {
    resolveMleBenchLeaderboardCsv(task, { repoRoot: process.env.TUI_SIM_MLE_BENCH_REPO }); // throws on LFS pointer / drift / missing
    return process.env.TUI_SIM_MLE_BENCH_DATA_DIR !== undefined;
  } catch {
    return false;
  }
}
```

Wire it into the `eligibleTasks` filter next to the others:

```js
if (requireRunnable && !mleBenchTaskIsRunnable(task)) return false;
```

Add `compactMleBenchMeta` + register it in `structuredMetadata` so specs keep the classification
(optional; the spec fingerprint already matches because `runtime/turns/evaluator` are copied):

```js
function compactMleBenchMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const keys = ["competitionId","tier","grader","competitionType","awardsMedals",
    "datasetSizeGb","datasetSizeText","gpuRequired","computeClass","leaderboard","classification"];
  const out = Object.fromEntries(keys.map((k) => [k, meta[k]]).filter(([, v]) => v !== undefined));
  return Object.keys(out).length > 0 ? out : undefined;
}
// in structuredMetadata(): const mleBench = compactMleBenchMeta(task.mleBench); ... { ...(mleBench ? { mleBench } : {}) }
```

## (4) corpus-sources.lock.json fragment

Add under `sources` (points at this family's source lock + checkout):

```json
"mle-bench": {
  "dataset": "openai/mle-bench",
  "repository": "https://github.com/openai/mle-bench.git",
  "commit": "507f92e1138bb6e40dac5c6ee7a6758e6424bf97",
  "checkout": "research/repos/mle-bench",
  "lock": "pty-harness/source-locks/mle-bench.lock.json",
  "records": 82,
  "grading": "deterministic Kaggle-progression medal thresholds (mle-bench-medal/v1); score via official per-competition grade_fn, medal via ported Grader.rank_score",
  "runtime": "mle-bench-kaggle-runtime/v1",
  "runnable": false,
  "blockedReason": "compute (GPU-day/task) + data (Kaggle download + `mlebench prepare`, 158GB lite / 3.3TB full) + leaderboard.csv shipped as git-LFS pointers"
}
```

`records: 82` = 75-competition MLE-Bench benchmark (22 low + 38 medium + 15 high) + 7 dev/extra
competitions present in the registry. If the corpus should carry only the 75-competition benchmark,
filter `buildMleBenchTasks` output to `tier !== "dev-extra"` at the call site (the 7 extras are
`3d`-free dev competitions like `spaceship-titanic`).

---

## Record shape (what the corpus builder emits)

```
id: "mle-bench-<competition>"      family: "mle-bench"   benchlmKey: "mleBench"
category: "coding"                 runtime: "mle-bench-kaggle-runtime/v1"   longRunning: true
runnable: false                    runnableReason: "<git-LFS + Kaggle-data (+ GPU) block>"
turns: [<answer-free ML task instruction>]
evaluator: { kind:"mle-bench-medal/v1", competitionId, requiredMedal:"bronze",
             leaderboardSha256:<git-LFS oid>, grader, competitionType, awardsMedals }
mleBench: { competitionId, tier, grader, datasetSizeGb, datasetSizeText, kaggleCategory,
            gpuRequired, gpuRequiredConfidence, computeClass, leaderboard:{sha256,bytes,lfsPointer},
            configSha256, gradeSha256, classification:{ runnable:false, reasons:[...] } }
source: { dataset:"openai/mle-bench", commit, sourceTaskId }
```

Answer material (private test labels, gold submissions) is **never** in the record, the turn text, or
any public artifact. The evaluator keeps medal thresholds only in the private `evidence` object,
which the `public-result.mjs` allowlist drops before publication (test: *evaluation survives the
public projection with thresholds redacted*).

## Grading contract (`mle-bench-medal/v1`)

- **Score** = `competition.grader(submission_df, answers)` — the official per-competition Python
  `grade_fn`, invoked operator-side via `runOfficialMleBenchGrader` (`official-cli` mode) or supplied
  as an official `CompetitionReport` JSON (`official-report` mode).
- **Medal** = `rankMleBenchScore(score, leaderboardScores)` — a faithful JS port of the pinned
  `Grader.rank_score`: `is_lower_better` from the best-first leaderboard's top-vs-bottom row;
  Kaggle-progression thresholds by team count (`[1,100)` / `[100,250)` / `[250,1000)` / `[1000,∞)`);
  `median_threshold` via order-independent, NaN-skipping median.
- **Pass** = `mleBenchRequiredMedalMet(rank, requiredMedal)`, default `requiredMedal:"bronze"`
  (any medal). Configurable to `gold` / `silver` / `bronze` / `median`.
- Fails **closed** on: LFS-pointer leaderboard, missing prepared answers, missing Python deps,
  drifted leaderboard `oid` — always with a precise reason, never a fabricated pass.

## Smoke (proof)

- **Medal-logic parity (real):** `rankMleBenchScore` (JS) vs the **actual pinned**
  `mlebench.grade_helpers.Grader.rank_score` (Python, imported behind a minimal `pandas`/`py7zr`/
  `yaml`/`tqdm` shim; `grade_helpers.py` sha256-verified against the lock) over 19 synthetic
  leaderboards covering every team-count bracket and both score directions ⇒ **IDENTICAL** medals +
  thresholds. Known-good (top score) earns gold in all boards; known-bad (worst score) earns no
  medal. Smoke driver kept in scratch (`mleb-smoke/`); reproduce with the shim + pinned checkout.
- **Real end-to-end competition grading:** BLOCKED here — `pandas`/`scikit-learn`/`py7zr` absent and
  no prepared answers/leaderboards. The `official-cli` path is exercised structurally; running it for
  real needs `pip install -e .` in the checkout + `mlebench prepare -c <id>` (Kaggle creds) +
  `git lfs pull`.
- **Unit tests:** `node --test mle-bench-evaluator.test.mjs mle-bench-corpus.test.mjs` ⇒ **20/20 pass**
  (medal brackets, both directions, requiredMedal gating, LFS fail-closed, CompetitionReport parse,
  82-record classification, fingerprint uniqueness/stability, public-artifact safety).

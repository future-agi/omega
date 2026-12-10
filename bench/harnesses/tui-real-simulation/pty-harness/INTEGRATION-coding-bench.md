# INTEGRATION — coding bundle (LiveCodeBench / BigCodeBench / EvalPlus)

Retained files:

- `pty-harness/coding-bench-environment.mjs` — provision a nonce-labelled python
  grading container lease, write the model's final-answer code + the official
  deterministic test material into it, run the official checker, return
  `{ kind, required, pass, evidence{ referenceValuesRedacted } }`.
- `pty-harness/coding-bench-lcb-testing-util.py` — vendored, byte-identical
  official LiveCodeBench `lcb_runner/evaluation/testing_util.py` (`run_test`).
- `pty-harness/coding-bench-corpus.mjs` — `buildCodingBenchTasks(options)` →
  normalized records tagged by sub-bench.
- `pty-harness/source-locks/coding-bench.lock.json` — pinned datasets + grading
  image digest.
- Tests: `coding-bench-corpus.test.mjs` (7), `coding-bench-environment.test.mjs`
  (10). Run: `node --test pty-harness/coding-bench-*.test.mjs`.

Record shape: `family` is `"evalplus" | "bigcodebench" | "livecodebench"`;
`id` is `"<family>-<problemId>"`; `category: "coding"`; `runtime:
"coding-bench-answer-runtime/v1"`. The model-visible `turns[0]` carries ONLY the
problem statement + entry contract. Reference material is operator-side:
evalplus/bigcodebench embed `codingBench.test` + `codingBench.canonicalSolution`
(dropped by the public-result allowlist — never publicly projected);
livecodebench keeps tests by-reference in `codingBench.testsRef` (byte slice
into the pinned jsonl).

The runtime uses the four shared files below. All snippets
mirror the existing Terminal-Bench 2.1 wiring.

---

## 1) `build-corpus-10k.mjs` — import + call

Add the import near the other builder imports:

```js
import { buildCodingBenchTasks } from "./pty-harness/coding-bench-corpus.mjs";
```

Inside `buildCorpus(...)`, after the Terminal-Bench block and before the
SWE-bench fill (so gradeable coding tasks displace ungradeable swe-bench-train
filler while the total stays 10k), add:

```js
// Coding bundle: EvalPlus (HumanEval+ 164, MBPP+ 378) + BigCodeBench (1140) are
// fully materializable from the pinned parquets/rows API. LiveCodeBench is
// adapter-complete but its 1.25 GB jsonl must be cached first (see the lock's
// materialization block); until then it contributes 0 records, reported as a block.
const codingBenchRecords = await buildCodingBenchTasks({
  cacheDir,               // same cacheDir buildCorpus already resolves
  offline,
  subbenches: ["evalplus-humanevalplus", "evalplus-mbppplus", "bigcodebench"], // add "livecodebench" once cached
});
let acceptedCodingBench = 0;
for (const task of codingBenchRecords) {
  consumed.codingBench = (consumed.codingBench ?? 0) + 1;
  if (records.length >= TARGET_COUNT) break;
  if (add(task)) acceptedCodingBench += 1;
}
```

`buildCodingBenchTasks` returns a plain array; `.blocks` on it lists any
sub-bench that could not be materialized (`{ subbench, runnable:false, reason }`)
— log it, do not throw. The builder reads `pty-harness/source-locks/coding-bench.lock.json`
by default (override with `options.lockPath`).

Note: no change to `validateLock` is required — the coding bundle is pinned in
its own `source-locks/coding-bench.lock.json`, not in the swebench/tau2/webarena
section of `corpus-sources.lock.json`. The fragment in §4 is provenance only.

---

## 2) `batch-drive.mjs` — oracle chain branch + provisioning

Add the imports next to the Terminal-Bench imports:

```js
import {
  destroyCodingBenchEnvironment,
  evaluateCodingBenchTask,
  isCodingBenchTask,
  provisionCodingBenchEnvironment,
  publicCodingBenchLeaseReceipt,
} from "./coding-bench-environment.mjs";
```

**Provision** (mirror the `terminalBenchEnvironment` block ~line 1363). The agent
does NOT work inside the grading container — it only answers with code — so the
lease is provisioned here and used at evaluation time:

```js
let codingBenchEnvironment = null;
if (isCodingBenchTask(task)) {
  codingBenchEnvironment = provisionCodingBenchEnvironment(task, workspace, { pull: true });
  if (codingBenchEnvironment?.status !== "ready") {
    const cleanup = destroyCodingBenchEnvironment(codingBenchEnvironment);
    recordSetupFailure(
      task,
      "coding-bench-environment-unavailable",
      "environmentError",
      codingBenchEnvironment?.error ?? "coding-bench provisioning failed",
      { codingBenchCleanup: cleanup },
    );
    continue;
  }
}
```

**Model isolation** — add a branch to `modelIsolationPolicy(...)` (it throws for
unknown families). Coding tasks need no browser and no special tools:

```js
if (isCodingBenchTask(task)) {
  return { allowedTools: [...CORE_MODEL_TOOLS], browserOrigins: [], sandboxEnv: {} };
}
```

**No tool fixture** — coding tasks are plain prompt→answer. In
`materializeTaskFixture(...)` return `{ extraArgs: [], fixture: null }` for
coding tasks (add an early `if (isCodingBenchTask(task)) return { extraArgs: [], fixture: null };`
before the webarena fallback), so the agent just receives `task.turns` and
replies with code.

**Oracle chain** (mirror ~line 1639; the coupling `??` order is significant —
place it before the SWE-bench fallback). Pass the agent's final answer:

```js
      ?? evaluateCodingBenchTask(task, codingBenchEnvironment, { answer: finalAnswer.answer })
```

**Catch/finally + cleanup** — extend the family guard and teardown (mirror the
terminal-bench cleanup at ~lines 1644 and 1654):

```js
// in the oracle catch's family guard:
oracle = task?.family === "webarena" || isTerminalBenchTask(task) || isCodingBenchTask(task) || /^swe-bench/i.test(String(task?.family ?? ""))
  ? { kind: "benchmark-private-oracle/v1", required: true, pass: false, error: ... }
  : undefined;

// in finally:
const codingBenchCleanup = destroyCodingBenchEnvironment(codingBenchEnvironment);
// and fail the oracle if a lease leaked, mirroring the terminal-bench block:
if (codingBenchEnvironment !== null && codingBenchCleanup.ok !== true) {
  oracle = { ...(oracle ?? { kind: "coding-bench-environment/v1", required: true }), pass: false, cleanupError: codingBenchCleanup.error };
}
```

Also add the public lease receipt to the result envelope (mirror the
`terminalBench` receipt at ~line 1734):

```js
...(codingBenchEnvironment !== null
  ? { codingBench: publicCodingBenchLeaseReceipt(codingBenchEnvironment), codingBenchCleanup }
  : {}),
```

The dry-run / fixture-plan path (~line 1283) may add a dry-run receipt for
symmetry, but it is optional:
`provisionCodingBenchEnvironment(task, workspace, { dryRun: true })`.

---

## 3) `select-batch.mjs` — gradeability predicate (runnable:false excluded)

Add the import:

```js
import { isCodingBenchTask, defaultCodingBenchCacheDir } from "./coding-bench-environment.mjs";
import { existsSync } from "node:fs"; // already imported
import { resolve } from "node:path"; // already imported
```

Add the predicate (mirror `terminalBenchTaskIsRunnable`):

```js
/**
 * EvalPlus / BigCodeBench embed their official test material in the record, so
 * they are runnable whenever that material is present. LiveCodeBench keeps tests
 * by-reference, so it is runnable only when the pinned jsonl slice is cached.
 */
function codingBenchTaskIsRunnable(task) {
  if (!isCodingBenchTask(task)) return true;
  const cb = task.codingBench ?? {};
  if (cb.subbench === "livecodebench") {
    const cacheFile = cb.testsRef?.cacheFile;
    if (typeof cacheFile !== "string" || cacheFile.length === 0) return false;
    return existsSync(resolve(defaultCodingBenchCacheDir(process.env), cacheFile));
  }
  return typeof cb.test === "string" && cb.test.length > 0;
}
```

Wire it into the `eligibleTasks` filter next to the other `requireRunnable`
guards:

```js
if (requireRunnable && !codingBenchTaskIsRunnable(task)) return false;
```

Add a `compactCodingBenchMeta` so the grader receives the test material in the
spec, and include it in `structuredMetadata(...)` (the grader in batch-drive
reads `task.codingBench`; without this the spec would carry the turn but no test
material). This does NOT change the material fingerprint — the coding families
fall through to `genericProjection`, which scores on `evaluator`/`oracle`/prompt
only, so `toSpec`'s fingerprint-stability assertion still holds:

```js
function compactCodingBenchMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const out = Object.fromEntries(
    ["subbench", "variant", "problemId", "entryPoint", "functionName", "libs",
     "pipPackages", "test", "canonicalSolution", "testsRef", "fnName"]
      .map((k) => [k, meta[k]]).filter(([, v]) => v !== undefined),
  );
  return Object.keys(out).length > 0 ? out : undefined;
}
// inside structuredMetadata(task):
const codingBench = compactCodingBenchMeta(task.codingBench);
return { ...(swebench ? { swebench } : {}), /* ... */, ...(codingBench !== undefined ? { codingBench } : {}) };
```

`task.evaluator` is already copied verbatim by `toSpec`, so `evaluator.gradingImage`
and `evaluator.testsSha256` reach the grader unchanged.

Coding tasks use `category: "coding"`, which `select-batch`'s stratified `order`
array already includes, and `timeoutFor` honors `task.timeout` (evalplus 180s,
bigcodebench 240s, livecodebench 300s).

---

## 4) `corpus-sources.lock.json` — provenance fragment

Add under `sources` (points at the family-owned lock; the coding bundle
validates itself in `coding-bench-corpus.mjs`):

```json
"codingBench": {
  "family": "coding-bench",
  "sourceLock": "pty-harness/source-locks/coding-bench.lock.json",
  "gradingImage": "python:3.11-slim@sha256:e031123e3d85762b141ad1cbc56452ba69c6e722ebf2f042cc0dc86c47c0d8b3",
  "subbenches": {
    "evalplus-humanevalplus": { "dataset": "evalplus/humanevalplus", "revision": "d32357cf319e50e9c8d8dab5ea876c72b0fd321b", "records": 164, "parquetSha256": "4436f5c03d77c17e0cbc57543b90665b5c1266f55a43992a5ed7922cd34a7558" },
    "evalplus-mbppplus": { "dataset": "evalplus/mbppplus", "revision": "b2d74c91837c3f2a20c1299ae98133cbe7cfa077", "records": 378, "parquetSha256": "dc20030b3788fccf617444edcb34138ef13d7e4fafd17bfcb8c1279dbb12399b" },
    "bigcodebench": { "dataset": "bigcode/bigcodebench", "revision": "b74c0d0bf70d2c0bc459be537895cca163007f1a", "config": "default", "split": "v0.1.4", "records": 1140, "parquetSha256": "d9a4965821c9507ebdfb551c288656b2d5fe553234f5183044333ca8a4018267" },
    "livecodebench": { "dataset": "livecodebench/code_generation_lite", "revision": "0fe84c3912ea0c4d4a78037083943e8f0c4dd505", "file": "test.jsonl", "materialization": "not-materialized-on-host (1.25 GB LFS split; disk-constrained)" }
  }
}
```

---

## Datasets / grading (pinned)

| sub-bench | family | dataset (revision) | records | grader | smoke |
|---|---|---|---|---|---|
| EvalPlus HumanEval+ | `evalplus` | `evalplus/humanevalplus` @ `d32357cf` | 164 | augmented `test` defines `check`; driver appends `check(entry_point)` | **verified** gold→pass, broken→fail |
| EvalPlus MBPP+ | `evalplus` | `evalplus/mbppplus` @ `b2d74c91` | 378 | augmented `test` self-executes (module-level asserts); no `check()` | **verified** gold→pass, broken→fail |
| BigCodeBench | `bigcodebench` | `bigcode/bigcodebench` @ `b74c0d0b` (v0.1.4) | 1140 | `test` `unittest.TestCases` via `unittest`; pass iff `wasSuccessful()` | **verified** gold→pass (10 tests), broken→fail |
| LiveCodeBench | `livecodebench` | `livecodebench/code_generation_lite` @ `0fe84c39` | (see block) | vendored official `run_test` over public+zlib/base64 private cases | adapter unit-tested vs synthetic slice; not materialized (1.25 GB LFS on a 99%-full disk) |

Grading image: `python:3.11-slim@sha256:e031123e3d85762b141ad1cbc56452ba69c6e722ebf2f042cc0dc86c47c0d8b3`,
pip pin `numpy==1.26.4`. BigCodeBench additionally pip-installs each row's
declared libs (import→distribution map in `BIGCODEBENCH_PIP_NAME_MAP`). LCB and
EvalPlus grade offline (network detached after the numpy install); BigCodeBench
keeps bridge networking because a minority of its official tests exercise
network-adjacent libraries.

Manual grade (operator): `node coding-bench-environment.mjs <task.json> <workspace> [answer.txt] [--gold] [--keep]`.
Gold self-check is flag-gated (`--gold` / `TUI_SIM_CODING_BENCH_GOLD=1`) and is
impossible for LiveCodeBench (the lite split ships no reference solutions).

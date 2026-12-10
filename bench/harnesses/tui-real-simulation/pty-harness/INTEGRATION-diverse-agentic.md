# INTEGRATION — diverse-agentic bundle (AppWorld + Spider 2 + AssistantBench)

Retained implementation files:

- `pty-harness/diverse-agentic-corpus.mjs` — `buildDiverseAgenticTasks()` → normalized records, family `"appworld"|"spider2"|"assistantbench"`, id `"<subbench>-<sourceId>"`, honest `classification.runnable`.
- `pty-harness/spider2-evaluator.mjs` — official execution-match grader (local-SQLite instances runnable).
- `pty-harness/assistantbench-evaluator.mjs` — official `question_scorer` deterministic answer match.
- `pty-harness/appworld-environment.mjs` — adapter + official `world.evaluate()` state-check reducer (runnable:false today; see below).
- `pty-harness/source-locks/diverse-agentic.lock.json` — pinned sources + per-engine feasibility.
- Tests: `*.test.mjs` for each of the four modules.

The pinned source lock records **637 total: appworld 57 (0 runnable), spider2 547
(135 runnable), and assistantbench 33 (33 runnable), for 168 runnable records.**

Grading is the official deterministic checker only — **no LLM judge anywhere.** All gold material lives in the operator-side `oracle` block, never in model-visible `turns`, and is projected redacted (`evidence.referenceValuesRedacted`) at grade time.

Grading needs no Docker/service lease for the two runnable sub-benches (**spider2, assistantbench**) — the oracle runs from the agent's final answer + operator-side local data. **But "no provisioning required" was wrong for the agent side, and batch-drive now provisions per family:**

- **spider2 (local-sqlite)** — `stageSpider2TaskData(task, workspace)` (in `spider2-evaluator.mjs`) copies the task's `<db>.sqlite` from the spider2-lite checkout (`resource/databases/spider2-localdb`) **read-only** into the sandbox workspace at `spider2-data/<db>.sqlite` before the turn, plus the record's `external_knowledge` document (`resource/documents/<name>`) when present — that document is model-visible context per the official spider-agent contract, not a gold answer. A general guidance line (`spider2TurnGuidance`, injected by `augmentSpider2Turn` exactly like `augmentSWEbenchTurn` injects environment facts) states the DB's workspace-relative path and the inspect-schema/validate-query contract. Missing checkout artifacts fail closed as `spider2-database-unavailable` (setup_failed) before any provider attempt. Spider2 stays non-web (`browserOrigins: []`).
- **open-web families (assistantbench / browsecomp / gaia / webvoyager)** — the prompt contract requires live-web research, so `modelIsolationPolicy` grants `browserOrigins: ["*"]` (the CLI's open-web sentinel: browser tools register with origin checks off while the shell sandbox stays network-none). An invariant guard (`openWebIsolationViolation`) fails the run as **setup_failed** — never a burned provider attempt — if an open-web family's effective isolation would expose zero web-capable tools.
- **AppWorld** would need a provisioned interactive environment and is runnable:false until that interface exists (non-web).

---

## (1) `build-corpus-10k.mjs` — import + call

Add the import near the other family builders:

```js
import { buildDiverseAgenticTasks } from "./pty-harness/diverse-agentic-corpus.mjs";
```

Inside `buildCorpus(...)`, after the Terminal-Bench block, add the records via the existing `add()` dedup helper (the builder is async and returns all three sub-benches):

```js
// Diverse agentic bundle: AppWorld + Spider 2 (spider2-lite) + AssistantBench.
const diverseAgentic = await buildDiverseAgenticTasks({ env: process.env });
let acceptedDiverseAgentic = 0;
for (const task of diverseAgentic) {
  consumed.diverseAgentic = (consumed.diverseAgentic ?? 0) + 1;
  if (add(task)) acceptedDiverseAgentic += 1;
}
if (acceptedDiverseAgentic !== diverseAgentic.length) {
  throw new Error(`diverse-agentic contributed ${acceptedDiverseAgentic}/${diverseAgentic.length} materially distinct tasks`);
}
```

Add `diverseAgentic: 0` to the `consumed` initializer object. No lock-hash gate is required in the builder itself (each record's material fingerprint is already distinct — verified in `diverse-agentic-corpus.test.mjs`); provenance is pinned in the source lock (section 4).

Data roots (overridable by env; defaults used above):
`TUI_SIM_SPIDER2_ROOT` (→ `research/repos/spider2/spider2-lite`), `TUI_SIM_APPWORLD_ROOT` / `TUI_SIM_ASSISTANTBENCH_DIR` (→ `~/.cache/omega/tui-real-simulation/{appworld,assistantbench}`).

---

## (2) `batch-drive.mjs` — oracle-chain branch (mirror the existing chain)

Add imports alongside the other family evaluators:

```js
import { evaluateSpider2Answer } from "./spider2-evaluator.mjs";
import { evaluateAssistantBenchAnswer } from "./assistantbench-evaluator.mjs";
import { evaluateAppWorldTask, isAppWorldTask } from "./appworld-environment.mjs";
```

Grading-side: spider2 executes the predicted SQL against a local SQLite DB from the checkout, and assistantbench scores the answer with a cached venv — no grading lease. Agent-side provisioning DOES exist (see the summary above): the batch loop stages spider2 workspace data via `stageSpider2TaskData` (fail-closed `spider2-database-unavailable`), injects `spider2TurnGuidance` into turn 0, and grants open-web `browserOrigins: ["*"]` to assistantbench (with the `openWebIsolationViolation` setup_failed guard). The oracle chain in `driveTask(...)` (the `oracle = ... ?? ...` ladder near line 1630) gains the answer-based evaluators — each returns `undefined` for non-family tasks, so they slot in like `evaluateWebArenaOfficialTask`:

```js
    oracle = scoreTau2TelecomFixture(fixture.fixture)
      ?? scoreWebArenaShoppingOracle(task, webArenaOracleBaseline, fixture.fixture, webArenaLease)
      ?? (task?.family === "webarena" && officialWebArenaSupport.supported
        ? evaluateWebArenaOfficialTask({ task, lease: webArenaLease, answer: finalAnswer.answer })
        : undefined)
      ?? evaluateTerminalBenchTask(task, terminalBenchEnvironment)
      ?? evaluateSpider2Answer(task, finalAnswer.answer)          // NEW
      ?? evaluateAssistantBenchAnswer(task, finalAnswer.answer)   // NEW
      ?? evaluateAppWorldTask(task)                               // NEW (fail-closed until runtime exists)
      ?? evaluateSWEbenchEnvironment(task, environment, {
        candidateArtifactPath: `${out}.candidate.patch`,
      });
```

Extend the `catch` fail-closed family guard (line ~1644) so a thrown grader still records a required failure rather than skipping:

```js
    oracle = task?.family === "webarena" || isTerminalBenchTask(task)
      || task?.family === "spider2" || task?.family === "assistantbench" || isAppWorldTask(task)
      || /^swe-bench/i.test(String(task?.family ?? ""))
      ? { kind: "benchmark-private-oracle/v1", required: true, pass: false,
          error: error instanceof Error ? error.message : String(error) }
      : undefined;
```

Notes:
- `evaluateAppWorldTask(task)` returns a fail-closed result carrying the precise unmet requirement. AppWorld records are runnable:false and excluded from graded selection (section 3), so it never reaches a real attempt — including it is defense-in-depth. When the AppWorld interactive runtime lands, pass `{ report }` from the driven world's `world.evaluate().to_dict()`.
- `finalAnswer.answer` is the same rendered final answer already fed to the WebArena evaluator.

---

## (3) `select-batch.mjs` — gradeability predicate (runnable:false excluded)

Add imports:

```js
import { isSpider2Task, spider2TaskIsRunnable } from "./spider2-evaluator.mjs";
import { isAssistantBenchTask, assistantBenchTaskIsRunnable } from "./assistantbench-evaluator.mjs";
import { isAppWorldTask, appworldTaskIsRunnable } from "./appworld-environment.mjs";
```

Add the predicate (mirrors `terminalBenchTaskIsRunnable`; verifies live infra — venv/DB presence — not just the record flag):

```js
/**
 * Diverse-agentic bundle: spider2 local-SQLite instances and assistantbench are
 * runnable when their local data + scorer venv are present; bq/sf spider2 and
 * all appworld records are runnable:false (creds / unwired interactive runtime)
 * and excluded from graded selection.
 */
function diverseAgenticTaskIsRunnable(task) {
  if (isSpider2Task(task)) return spider2TaskIsRunnable(task, process.env);
  if (isAssistantBenchTask(task)) return assistantBenchTaskIsRunnable(task, process.env);
  if (isAppWorldTask(task)) return appworldTaskIsRunnable(task, process.env);
  return true;
}
```

Add it to the `eligibleTasks` filter alongside the other `requireRunnable` guards:

```js
  if (requireRunnable && !diverseAgenticTaskIsRunnable(task)) return false;
```

No change to `toSpec`/`structuredMetadata` is required: each evaluator reads its grading material from `task.oracle` (and `task.evaluator`), both of which `toSpec` already forwards, so the material-fingerprint round-trip assertion holds (verified — 0 mismatches across all 637 records). Family-descriptive keys (`spider2`/`assistantbench`/`appworld`/`classification`) are intentionally not part of the material fingerprint. Optionally, `structuredMetadata` can compact them for readability, but it is not needed for grading.

---

## (4) `corpus-sources.lock.json` — fragment

Add under `sources`, pointing at the detailed family lock:

```json
"diverseAgentic": {
  "sourceLock": "pty-harness/source-locks/diverse-agentic.lock.json",
  "records": 637,
  "runnable": 168,
  "subBenches": {
    "spider2": {
      "repository": "https://github.com/xlang-ai/Spider2.git",
      "commit": "01a4c67c1e3f6ab9032716b050a927abbb245f65",
      "suite": "spider2-lite",
      "records": 547,
      "runnable": 135,
      "runtime": "spider2-lite-task-runtime/v1"
    },
    "assistantbench": {
      "dataset": "AssistantBench/AssistantBench",
      "revision": "482cbbc0400f6d048438c4021727f21a10cbff49",
      "split": "validation",
      "records": 33,
      "runnable": 33,
      "rowsSha256": "842a4c9468fa469da25e1bda55819c48dca66f20637dde52066a1f854d6a58e1",
      "runtime": "assistantbench-task-runtime/v1"
    },
    "appworld": {
      "repository": "https://github.com/StonyBrookNLP/appworld.git",
      "package": "appworld==0.1.3.post1",
      "dataVersion": "0.1.0",
      "split": "dev",
      "records": 57,
      "runnable": 0,
      "runtime": "appworld-task-runtime/v1",
      "unmet": "no interactive code-exec interface in the harness + stripped ground-truth solution"
    }
  }
}
```

---

## Local validation

- **Spider2-lite execution-match** (`local004`, DB `E_commerce`): gold SQL → `pass:true` (`executed:true`); `SELECT 1 AS x` → `pass:false`; empty/unfenced answer → `pass:false`. Runs the SQL against the shipped SQLite DB and compares to the gold result set with the pinned official comparator.
- **AssistantBench answer match**: exact number `14.2`/`14.2` → `pass:true` (accuracy 1.0); wrong `99999` → `pass:false`; exact JSON-array list → accuracy 1.0; partial list → partial F1 (below the default 1.0 threshold). Official `question_scorer` in the cached venv; gold never echoed (only a sha256).
- **AppWorld**: no driven-world report → fail-closed with the precise unmet requirement; synthetic official report `success:true/false` → `pass` mirrors `TestTracker.success`.

`node --test` over the four `*.test.mjs`: **24 passed, 0 failed, 0 skipped.** Every module passes `node --check`.

## Feasibility ledger (honest)

| Sub-bench | Grader | Runnable | Precise blocker (if any) |
|---|---|---|---|
| Spider 2 (spider2-lite) `local###` | execution-match vs gold result set | ✅ 135 | — |
| Spider 2 `bq*`/`ga*` | execution-match | ❌ 205 | Google BigQuery credentials + billing |
| Spider 2 `sf_*` | execution-match | ❌ 207 | Snowflake credentials |
| AssistantBench (validation) | official `question_scorer` | ✅ 33 | — (live-web answer drift caveat; grading is local) |
| AppWorld (dev) | official `world.evaluate()` state check | ❌ 57 | no interactive code-exec interface in the PTY harness + shared snapshot strips the encrypted ground-truth solution (`appworld install`) |

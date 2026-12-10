# INTEGRATION — bfcl (Berkeley Function-Calling Leaderboard, AST categories)

Family `bfcl`. Deterministic local grading via the **official** BFCL `ast_checker`
(pinned gorilla checkout) invoked through a Python subprocess shim. The model emits
the function call(s) as its textual final answer; the evaluator parses that answer
with the official prompting decoder and grades it with `ast_checker`. No answers,
possible-answer files, or gold values ever enter corpus records or public artifacts.

The family implementation and shared runtime wiring are listed below.

## Retained files

- `pty-harness/bfcl-corpus.mjs` — `buildBfclTasks(root, source)` (async), `bfclTask`,
  `loadBfclCategoryTasks`, `bfclTurnText`, `bfclManifestDigest`.
- `pty-harness/bfcl-evaluator.mjs` — `evaluateBfclTask(task, {answer}, options)`,
  `isBfclTask`, `bfclManifest`, `readBfclCategoryQuestions`, `resolveBfclRoot`,
  `resolveBfclPython`, `bfclCategoryDataPaths`, `runBfclGoldCheck`, plus constants
  (`BFCL_FAMILY`, `BFCL_AST_KIND`, `BFCL_RUNTIME`, `BFCL_AST_CATEGORIES`).
- `pty-harness/bfcl-ast-shim.py` — subprocess over the official checker (`manifest`
  and `grade` modes). Sole reader of possible_answer; sole content-hash authority.
- `pty-harness/bfcl-corpus.test.mjs`, `pty-harness/bfcl-evaluator.test.mjs` — 15
  tests, all passing (`node --test`).
- `pty-harness/source-locks/bfcl.lock.json` — pinned commit + per-category counts +
  aggregate manifest digest + grader/venv/stub provenance + excluded-category inventory.

## Prerequisites (grading runtime)

The official Java/JavaScript parsers need `tree_sitter`; the decoder needs
`tenacity`/`filelock`. A dedicated venv holds exactly the pinned grading deps:

```
uv venv --python 3.12 ~/.cache/omega/tui-real-simulation/bfcl-venv
uv pip install --python ~/.cache/omega/tui-real-simulation/bfcl-venv/bin/python \
  "tree_sitter==0.21.3" "tree-sitter-java==0.21.0" "tree-sitter-javascript==0.21.4" \
  "tenacity>=8.5.0" filelock
```

Overrides: `TUI_SIM_BFCL_ROOT` (checkout `.../berkeley-function-call-leaderboard`),
`TUI_SIM_BFCL_PYTHON` (grading interpreter), `TUI_SIM_BFCL_SHIM` (shim path).
The only stub is `bfcl_eval.constants.model_config.MODEL_CONFIG_MAPPING` →
`{omega-prompting: underscore_to_dot=False}`, which avoids importing the provider
API-client universe and is the exact official behaviour for a prompting model that
emits function names verbatim. No grading logic is stubbed.

## Inventory (BFCL_v4, gorilla @ 6ea57973)

Runnable (single-turn AST, official `ast_checker` + possible_answer) — **2501 tasks**:

| category | records | language |
|---|---|---|
| simple_python | 400 | python |
| simple_java | 100 | java |
| simple_javascript | 50 | javascript |
| multiple | 200 | python |
| parallel | 200 | python |
| parallel_multiple | 200 | python |
| live_simple | 258 | python |
| live_multiple | 1053 | python |
| live_parallel | 16 | python |
| live_parallel_multiple | 24 | python |

Excluded (not built; see `source-locks/bfcl.lock.json` → `scope.excluded` for full reasons):
`irrelevance`/`live_irrelevance`/`live_relevance` (relevance checker, no possible_answer,
interface mismatch); `multi_turn_*` (state-based `multi_turn_checker` needs a multi-step
tool-executing rollout, not a single-answer AST check); `memory_*` (memory backend +
rollout); `web_search_*` (live web); `format_sensitivity` (non-scoring prompt-variation);
`exec_*`/`rest`/`sql`/`chatable` (external API/REST/SQL execution).

## (1) build-corpus-10k.mjs — import + call

Add the import (top, with the other builder imports):

```js
import { buildBfclTasks } from "./pty-harness/bfcl-corpus.mjs";
```

In the main build flow, after the terminal-bench block and before the swe-bench fill
(so material-fingerprint dedup is deterministic), add:

```js
const bfclSource = lock.sources.bfcl;
if (bfclSource !== undefined) {
  let acceptedBfcl = 0;
  for (const record of await buildBfclTasks(root, bfclSource)) {
    if (add(record)) acceptedBfcl += 1;
  }
  if (acceptedBfcl !== bfclSource.records) {
    throw new Error(`BFCL contributed ${acceptedBfcl}/${bfclSource.records} materially distinct tasks`);
  }
}
```

`buildBfclTasks` is **async** — `await` it. It self-verifies the checkout against
`source.manifestSha256`, per-category counts, and total `source.records`.

Optional `validateLock` addition (mirror the terminal-bench optional block):

```js
if (sources.bfcl !== undefined) {
  const bfcl = requiredRecord(sources.bfcl, "source lock BFCL source");
  requiredString(bfcl.path, "BFCL path");
  if (!Number.isInteger(bfcl.records) || bfcl.records < 1) throw new Error("BFCL records must be positive");
  if (!/^[a-f0-9]{64}$/u.test(String(bfcl.manifestSha256))) throw new Error("BFCL manifestSha256 must be a sha256");
  if (!Array.isArray(bfcl.categories) || bfcl.categories.length === 0) throw new Error("BFCL categories must be a non-empty array");
}
```

## (2) batch-drive.mjs — oracle chain + isolation (no provisioning)

BFCL needs **no** container/lease/environment — it is a pure textual-answer grader
(like the WebArena official string-match path). Add the import:

```js
import { evaluateBfclTask, isBfclTask } from "./bfcl-evaluator.mjs";
```

Oracle chain (the `oracle = scoreTau2TelecomFixture(...) ?? ... ?? evaluateSWEbenchEnvironment(...)`
expression, ~line 1630) — add one branch. `evaluateBfclTask` returns `undefined` for
non-BFCL tasks, so ordering is safe:

```js
      ?? evaluateBfclTask(task, { answer: finalAnswer.answer })
```

Catch guard (the `catch (error)` right below the chain, ~line 1644) — add `isBfclTask(task)`
so a BFCL grader error yields a failed oracle rather than `undefined`:

```js
    oracle = task?.family === "webarena" || isTerminalBenchTask(task) || isBfclTask(task) || /^swe-bench/i.test(String(task?.family ?? ""))
```

`modelIsolationPolicy(task, fixture, environment)` — add a branch before the
final `throw`. BFCL is answer-only (no tools, no browser, no sandbox env), and
answer-only is expressed with the FIRST-CLASS sentinel, **never** an empty
`allowedTools` list: `modelIsolationEnvironment` keeps its ≥1-tool invariant and
rejects `[]`, while the one-entry `["none"]` sentinel
(`ANSWER_ONLY_TOOL_SENTINEL` from `model-isolation.mjs`) configures a
deny-all-tools sandbox — no runtime tool is named `none`, so nothing registers
and the model can only answer with text. The sentinel round-trips the
`TUI_SIM_ALLOWED_TOOLS` JSON env path (`parseIsolationListEnv` →
`normalizeIsolationToolPolicy`) unchanged:

```js
  if (isBfclTask(task)) {
    return { allowedTools: [ANSWER_ONLY_TOOL_SENTINEL], browserOrigins: [], sandboxEnv: {} };
  }
```

The composition test in `batch-drive.test.mjs` ("every family isolation policy
is accepted by the model-isolation validation seam") iterates every family
branch of `modelIsolationPolicy` and asserts `normalizeIsolationToolPolicy`
accepts its output — wiring a future family with an isolation-incompatible
policy (like the old `allowedTools: []`) fails that test instead of crashing
`run-task.mjs` at run time.

No changes to `materializeTaskFixture`/provisioning: the fixture preps already
early-return `{ extraArgs: [], fixture: null }` for non-matching families, and the
dry-run `provisionSWEbenchEnvironment`/`provisionTerminalBenchEnvironment` both return
`null` for BFCL, so the fixture-plan path also works unchanged.

## (3) select-batch.mjs — gradeability predicate (runnable:false excluded)

Add imports:

```js
import { bfclCategoryDataPaths, isBfclTask, resolveBfclPython, resolveBfclRoot } from "./bfcl-evaluator.mjs";
```

Add the predicate (mirror `terminalBenchTaskIsRunnable`) — a BFCL task is runnable only
when the record is runnable, the pinned checkout material is present, and the grading
interpreter exists:

```js
function bfclTaskIsRunnable(task) {
  if (!isBfclTask(task)) return true;
  if (task?.runnable === false) return false;
  const category = task?.evaluator?.bfclCategory ?? task?.bfcl?.category;
  const sourceId = task?.evaluator?.sourceId ?? task?.bfcl?.sourceId;
  if (typeof category !== "string" || typeof sourceId !== "string") return false;
  try {
    const root = resolveBfclRoot(process.env);
    const { questionPath, possibleAnswerPath } = bfclCategoryDataPaths(root, category);
    return existsSync(questionPath) && existsSync(possibleAnswerPath) && existsSync(resolveBfclPython(process.env));
  } catch {
    return false;
  }
}
```

Wire it into the `eligibleTasks` filter next to the other `requireRunnable` guards:

```js
  if (requireRunnable && !bfclTaskIsRunnable(task)) return false;
```

Optional (recommended for spec parity): add `compactBfclMeta` and include it in
`structuredMetadata` so the `bfcl` display block reaches the spec. This is **not**
required for grading — `toSpec` already forwards `task.evaluator`, and
`evaluateBfclTask` reads `bfclCategory`/`sourceId`/`language`/`contentSha256` from
`task.evaluator`:

```js
function compactBfclMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const output = Object.fromEntries(
    ["dataset", "category", "language", "sourceId", "contentSha256", "astCheckable"]
      .map((key) => [key, meta[key]])
      .filter(([, value]) => value !== undefined),
  );
  return Object.keys(output).length > 0 ? output : undefined;
}
// inside structuredMetadata():
//   const bfcl = compactBfclMeta(task.bfcl);
//   ...(bfcl !== undefined ? { bfcl } : {}),
```

BFCL records use `category: "tool-call"`, already present in the select-batch ordering
buckets, so they are drawn by the family-stratified sampler with no ordering change.

## (4) corpus-sources.lock.json fragment

Add a `bfcl` key under `sources`. The authoritative copy is the `source` object of
`pty-harness/source-locks/bfcl.lock.json` — inline it verbatim (same pattern as the
other inlined sources). Minimal shape:

```json
"bfcl": {
  "family": "bfcl",
  "dataset": "ShishirPatil/gorilla berkeley-function-call-leaderboard",
  "repository": "https://github.com/ShishirPatil/gorilla.git",
  "commit": "6ea57973c7a6097fd7c5915698c54c17c5b1b6c8",
  "checkout": "research/repos/gorilla",
  "path": "research/repos/gorilla/berkeley-function-call-leaderboard",
  "versionPrefix": "BFCL_v4",
  "records": 2501,
  "manifestSha256": "b9663741a26d0ccbbb90d060323a14837ae98eead8d82b4d3d86af27ee72eb22",
  "categories": ["simple_python","simple_java","simple_javascript","multiple","parallel","parallel_multiple","live_simple","live_multiple","live_parallel","live_parallel_multiple"],
  "runtime": "bfcl-ast-task-runtime/v1"
}
```

Note: `corpus.records` in corpus-sources.lock.json is fixed at 10000 and `validateLock`
requires exactly that total; adding 2501 BFCL records is part of reaching the 10k mix.

## Smoke (real, reproducible)

`simple_python_0` (`calculate_triangle_area(base, height)`), documented gold picks the
first acceptable value of each parameter:

- gold `[calculate_triangle_area(base=10, height=5)]` → `evaluateBfclTask.pass = true`
- wrong `[calculate_triangle_area(base=99, height=1)]` → `pass = false`
  (`errorType: value_error:others`)

Reproduce via CLI:

```
node pty-harness/bfcl-evaluator.mjs simple_python simple_python_0 '[calculate_triangle_area(base=10, height=5)]'   # exit 0, pass:true
node pty-harness/bfcl-evaluator.mjs simple_python simple_python_0 '[calculate_triangle_area(base=99, height=1)]'   # exit 1, pass:false
```

## Notes / risks

- The `omega-prompting` model name maps to `underscore_to_dot=False` (verbatim function
  names). This is the semantically correct grading configuration for a prompting interface
  that hands the model literal schema names; it is documented in the lock.
- Grade-time drift is caught by `lockedContentSha256` (shim recomputes per task); build-time
  drift by `source.manifestSha256`. If the checkout or venv is absent, `evaluateBfclTask`
  fails closed (`pass:false`) and `bfclTaskIsRunnable` excludes the task — never a blind pass.
- Java/JavaScript grading uses the real pinned tree-sitter parsers (100 + 50 tasks); if those
  wheels cannot install on a host, drop `simple_java`/`simple_javascript` from `source.categories`
  and adjust `records` (the other 2351 python-path tasks are unaffected).

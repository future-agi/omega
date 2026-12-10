# INTEGRATION — Toolathlon (The Tool Decathlon)

Family: **`toolathlon`** · Dataset: **hkust-nlp/Toolathlon** (ICLR 2026), pinned commit
`6bf23fde7383086eb05e27eb1c5b77fe82c4b503` · 108 tasks · grading = the official
per-task deterministic state-check `tasks/finalpool/<task>/evaluation/main.py`
(exit code 0 = pass, mirroring `utils/evaluation/evaluator.py`). **No LLM judge**
(verified across all 108 checkers). **No hardcoded answers** — reference state lives
only in each task's operator-side `groundtruth_workspace/`.

Retained files:

- `pty-harness/toolathlon-environment.mjs` — read/classify task material, nonce-labelled
  workspace lease (lease manifest lives OUTSIDE the agent workspace), official checker
  invocation, flag-gated gold self-check, public lease receipt.
- `pty-harness/toolathlon-corpus.mjs` — `buildToolathlonTasks(root, source)` → 108 records.
- `pty-harness/toolathlon-environment.test.mjs` — 14 tests (all pass).
- `pty-harness/source-locks/toolathlon.lock.json` — commit + per-task content hashes +
  harness-contract file hashes + classification counts.

## Feasibility classification (the runnable axis)

Classification key = each task's `task_config.json` `needed_mcp_servers`, mapped by
`configs/mcp_servers/*.yaml` + `global_preparation/how2register_accounts.md`:

| class | count | runnable now | meaning |
|---|---|---|---|
| `local-pure`   | **15** | **true**  | only workspace-local stdio MCP servers (filesystem/terminal/excel/pdf-tools/word/pptx/memory/git/time/howtocook) — provisioned + graded here with zero external infra |
| `local-docker` | 18 | false | class-(a) deterministic but needs the official local Docker stack (canvas/emails/woocommerce/k8s) via `global_preparation/deploy_containers.sh`; the harness does not provision it |
| `external-saas`| 52 | false | needs registered external accounts / API keys (google-cloud, google_sheet/calendar/forms/map, github, wandb, notion, snowflake, huggingface, youtube, web_search) |
| `live-web`     | 23 | false | keyless but hits the live public internet (fetch, playwright_with_chunk, scholarly, arxiv_local, arxiv-latex, yahoo-finance, rail_12306, youtube-transcript) — non-hermetic |

- **Class (a) fully-local deterministic (feasibilityClass "a")** = local-pure + local-docker = **33**.
- **runnable:true right now** = local-pure = **15**. Records carry `runnable`, `toolathlon.feasibilityClass`,
  and `toolathlon.unmetRequirement` (precise unmet requirement string for every non-runnable class).
- Class (c) LLM-judge does not occur in Toolathlon.

To lift the 18 `local-docker` tasks to runnable: run the official
`bash global_preparation/deploy_containers.sh` + fill `configs/token_key_session.py`
(Canvas LMS + Poste.io mail + WooCommerce + a local kind/k8s cluster). Then relax
`toolathlonTaskIsRunnable` (below) to also admit `local-docker` and teach
`makeToolathlonEnvironmentPlan` to bring those services up.

## Runtime wiring

### 1) `build-corpus-10k.mjs` — import + call

Add near the other family imports (top of file):

```js
import { readFileSync } from "node:fs"; // already imported; reuse
import { buildToolathlonTasks } from "./pty-harness/toolathlon-corpus.mjs";
const TOOLATHLON_LOCK_KEY = "toolathlon";
```

In the corpus-assembly loop in `buildCorpus(...)` (mirror the
`terminalBenchSource`/`loadTerminalBenchTasks` block, ~line 541), add:

```js
const toolathlonSource = lock.sources[TOOLATHLON_LOCK_KEY];
if (toolathlonSource !== undefined) {
  // The authoritative per-task hashes + path live in the family source-lock.
  const toolathlonLock = JSON.parse(
    readFileSync(resolve(here, "pty-harness", "source-locks", "toolathlon.lock.json"), "utf8"),
  );
  let acceptedToolathlon = 0;
  for (const record of buildToolathlonTasks(root, toolathlonLock)) {
    consumed.toolathlon = (consumed.toolathlon ?? 0) + 1;
    if (add(record)) acceptedToolathlon += 1;
  }
  if (acceptedToolathlon !== toolathlonLock.records) {
    throw new Error(`Toolathlon contributed ${acceptedToolathlon}/${toolathlonLock.records} materially distinct tasks`);
  }
}
```

`buildToolathlonTasks(root, source)` resolves `resolve(root, source.path, "tasks/finalpool")`
where `source.path = "research/repos/toolathlon"` and `root` is the omega checkout root
(same base as the `tau2` / `swebench` checkouts). It verifies every task's content hash
against the lock and throws on drift. Records: `id = "toolathlon-<task>"`, `family = "toolathlon"`,
`category = "tool-use"`, `runnable` = true only for local-pure.

Also add the lock validator (mirror the Terminal-Bench block in `validateSourceLock`):
require `sources.toolathlon.commit`, `sources.toolathlon.records === 108`, and
`sources.toolathlon.sourceLock` be a string.

### 2) `batch-drive.mjs` — oracle chain + provisioning (mirror the Terminal-Bench branch)

Imports (with the other environment imports, ~line 40):

```js
import {
  destroyToolathlonEnvironment,
  evaluateToolathlonTask,
  isToolathlonTask,
  provisionToolathlonEnvironment,
  publicToolathlonLeaseReceipt,
  toolathlonFixtureInstructions,
} from "./toolathlon-environment.mjs";
```

**Provisioning** — beside the `isTerminalBenchTask(task)` provisioning block (~line 1363),
add a sibling that provisions and fails-closed identically:

```js
let toolathlonEnvironment = null;
if (isToolathlonTask(task)) {
  toolathlonEnvironment = provisionToolathlonEnvironment(task, workspace, {});
  if (toolathlonEnvironment?.status !== "ready") {
    const cleanup = destroyToolathlonEnvironment(toolathlonEnvironment);
    recordSetupFailure(
      task,
      "toolathlon-environment-unavailable",
      "environmentError",
      toolathlonEnvironment?.error ?? "Toolathlon provisioning failed",
      { toolathlonCleanup: cleanup },
    );
    continue;
  }
}
```

**Fixture** — in `materializeTaskFixture`, add a Toolathlon branch mirroring
`materializeTerminalBenchFixture` (fixture kind `omega-tui-sim-tool-fixture/v1`,
`domain: "toolathlon"`, instructions from `toolathlonFixtureInstructions(toolathlonEnvironment)`,
and thread `toolathlonEnvironment` in through `materializeTaskFixture` options like
`terminalBenchEnvironment` is).

**Model isolation** — in `modelIsolationPolicy`, add before the final throw:

```js
if (isToolathlonTask(task)) {
  return { allowedTools: [...CORE_MODEL_TOOLS], browserOrigins: [], sandboxEnv: {} };
}
```

**Oracle chain** — extend the `oracle = ... ?? ...` chain (~line 1639), before the
SWE-bench fallback:

```js
oracle = scoreTau2TelecomFixture(fixture.fixture)
  ?? scoreWebArenaShoppingOracle(task, webArenaOracleBaseline, fixture.fixture, webArenaLease)
  ?? (task?.family === "webarena" && officialWebArenaSupport.supported
      ? evaluateWebArenaOfficialTask({ task, lease: webArenaLease, answer: finalAnswer.answer })
      : undefined)
  ?? evaluateToolathlonTask(task, toolathlonEnvironment)      // <-- add
  ?? evaluateTerminalBenchTask(task, terminalBenchEnvironment)
  ?? evaluateSWEbenchEnvironment(task, environment, { candidateArtifactPath: `${out}.candidate.patch` });
```

`evaluateToolathlonTask` returns `undefined` for non-Toolathlon tasks, so the `??`
chain is unaffected for other families. It runs the official checker via
`uv run --frozen python` from the pinned checkout (production default) and grades on
its exit code. **Cleanup** — in the `finally`, mirror the terminal-bench cleanup:
`toolathlonCleanup = destroyToolathlonEnvironment(toolathlonEnvironment);` and fold a
cleanup failure into the oracle exactly as `terminalBenchCleanup` does. Add
`isToolathlonTask(task)` to the `catch` family guard that emits the fallback
`benchmark-private-oracle/v1`. In the fixture-plan (dry-run) branch (~line 1283) add
`provisionToolathlonEnvironment(task, workspace, { dryRun: true })` + a
`publicToolathlonLeaseReceipt` line mirroring the terminal-bench dry-run receipt.

### 3) `select-batch.mjs` — gradeability predicate (excludes runnable:false)

Import (beside the terminal-bench imports, ~line 14):

```js
import { isToolathlonTask, resolveToolathlonTaskDir } from "./toolathlon-environment.mjs";
import { existsSync } from "node:fs"; // already imported; reuse
```

Add the predicate next to `terminalBenchTaskIsRunnable`:

```js
/**
 * Toolathlon tasks are runnable only when the record is local-pure (runnable:true
 * in the corpus) AND the official checker material is present in the local checkout.
 * local-docker / external-saas / live-web records carry runnable:false and are excluded.
 */
function toolathlonTaskIsRunnable(task) {
  if (!isToolathlonTask(task)) return true;
  if (task?.toolathlon?.runnable !== true) return false;
  try {
    const dir = resolveToolathlonTaskDir(task, process.env);
    return existsSync(resolve(dir, "evaluation", "main.py")) && existsSync(resolve(dir, "docs", "task.md"));
  } catch {
    return false;
  }
}
```

Add one line to the `eligibleTasks` filter (beside the terminal-bench line, ~line 165):

```js
if (requireRunnable && !toolathlonTaskIsRunnable(task)) return false;
```

### 4) `corpus-sources.lock.json` — fragment pointing at the source-lock

Add under `"sources"` (the authoritative 108-task hashes live in the family
source-lock; this entry is a pinned pointer that `build-corpus-10k.mjs` reads):

```json
"toolathlon": {
  "dataset": "hkust-nlp/Toolathlon",
  "repository": "https://github.com/hkust-nlp/Toolathlon.git",
  "commit": "6bf23fde7383086eb05e27eb1c5b77fe82c4b503",
  "path": "research/repos/toolathlon",
  "records": 108,
  "runnableNow": 15,
  "feasibilityClassA": 33,
  "sourceLock": "pty-harness/source-locks/toolathlon.lock.json"
}
```

## Dataset acquisition (already done)

```bash
cd <omega>/research/repos            # sibling of the tau2-bench checkout
git clone https://github.com/hkust-nlp/Toolathlon.git toolathlon
git -C toolathlon checkout 6bf23fde7383086eb05e27eb1c5b77fe82c4b503
cd toolathlon && uv sync --frozen    # materializes requires-python==3.12.11 env (rc=0 verified)
```

`TUI_SIM_TOOLATHLON_ROOT` overrides the default checkout path
(`<omega>/research/repos/toolathlon`). `TUI_SIM_TOOLATHLON_GOLD=1` gates the gold
self-check; `TUI_SIM_TOOLATHLON_RUNNER` / `TUI_SIM_TOOLATHLON_UV` override the runner.

## Smoke (real, no agent) — validates the checker

```
node toolathlon-environment.mjs privacy-desensitization <ws> --gold
```

Provision (local-pure, no preprocess) → **ready**; negative control (empty workspace) →
`pass:false` (checker exit 1); gold check (seed `groundtruth_workspace` = the documented
expected final state, then run the official `uv run --frozen python evaluation/main.py`) →
`pass:true` (exit 0); lease destroyed. Run this smoke locally before relying on the
checker path in a campaign.

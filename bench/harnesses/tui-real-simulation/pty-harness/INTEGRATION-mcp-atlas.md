# INTEGRATION — mcp-atlas

Family: `mcp-atlas` — Scale AI's **MCP-Atlas** tool-use benchmark over real MCP servers
(`ScaleAI/MCP-Atlas` on Hugging Face; harness `scaleapi/mcp-atlas`; arXiv 2602.00933). 1,000
expert-written tasks total across 36 real MCP servers / 220 tools; single-turn natural-language
prompts that require 3–6 cross-server tool calls under a controlled `ENABLED_TOOLS` exposure.

## Honest status (feasibility-first, verified against primary sources 2026-07-12)

- **The dataset is public and ungated.** The open split is 500 tasks (`ScaleAI/MCP-Atlas`, config
  `default`, split `train`, revision `b5bcde2236c0b8772020e13dea4e481241e78677`). The builder emits
  all 500 as real records from the pinned dataset.
- **The other 500 tasks are held out.** Private leaderboard-integrity validation set: task ids,
  prompts, and claims were **never released**, so those records are **not enumerable** and the
  builder emits **nothing** for them (fabricating 500 ids would be dishonest). Documented as
  `MCP_ATLAS_HELD_OUT` (`records: 500, enumerable: false, reason: "held-out split"`).
- **There is NO official deterministic checker.** The only official scorer is
  `services/scoring/score_claims.py` — **LLM-as-judge claim coverage**: each GTFA claim is judged
  `fulfilled` (1.0) / `partially_fulfilled` (0.5) / `not_fulfilled` (0.0) by a judge model
  (default `gemini/gemini-3.1-pro-preview`), averaged against 0.50/0.75 pass thresholds. The
  reference `TRAJECTORY` column is documented as post-evaluation diagnostics, never scoring.
- **Classification result:** class-(a) public+deterministic = **0 tasks**; class-(b) held-out =
  500 tasks (not emitted); class-(c) **judge-only = all 500 public records**. Every emitted record
  is `classification.runnable: false`, `classification.class: "judge-only"`. `evaluateMcpAtlasTask`
  **fails closed** — deterministically returns `pass:false, blocked:true` with the precise unmet
  requirement, and never invents an unofficial substitute grader.
- The sandbox provisioner is real (the official single image behind a nonce-labelled owned lease)
  so the family flips live the moment Scale ships an official deterministic path.

## Retained files

| File | Role |
|---|---|
| `pty-harness/mcp-atlas-corpus.mjs` | `buildMcpAtlasTasks()` → 500 normalized judge-only records from the pinned HF dataset |
| `pty-harness/mcp-atlas-environment.mjs` | official single-image sandbox lease (owned/nonce-labelled) + `evaluateMcpAtlasTask` (fails closed) |
| `pty-harness/mcp-atlas-corpus.test.mjs` | 10 tests (node --test) incl. the real pinned-dataset build |
| `pty-harness/mcp-atlas-environment.test.mjs` | 10 tests (node --test) with a fake-docker runner |
| `pty-harness/source-locks/mcp-atlas.lock.json` | HF dataset revision + parquet sha256 + rows-API pin + harness commit + sandbox image digest |
| checkout: `research/repos/mcp-atlas` | `scaleapi/mcp-atlas` @ `d01e9b590e931f877bc01565ab57d191603561f6` (scorer + sandbox source) |
| cache: `~/.cache/omega/tui-real-simulation/mcp-atlas-<rev>{.parquet,-train-{0..400}.json}` | pinned dataset (parquet sha256-verified + 5 rows-API pages) |

Record shape highlights: `id: mcp-atlas-<taskKey>` (24-char lowercase hex), `family: "mcp-atlas"`,
`category: "tool-call"`, `longRunning: true`, `timeout: 230000`, `turns: [PROMPT]` (exactly the
official prompt), `mcpAtlas.enabledTools` = official controlled tool exposure,
`mcpAtlas.oracleMaterial` = `{ gtfaClaims, trajectory }` (operator-side), `oracle` = redacted
operator-side marker (`operatorSide:true, redacted:true`), `classification.runnable: false`.

## 1) build-corpus-10k.mjs — import + call to add

`buildMcpAtlasTasks` is **async** and reads the pinned lock + cached rows (no network when the
cache is present; it fails loud on parquet-sha256 drift). Mirror the async `loadWebArenaTasks`
call site:

```js
import { buildMcpAtlasTasks } from "./pty-harness/mcp-atlas-corpus.mjs";
// ... alongside the other family builders (after webArenaRows/tau2Rows are assembled):
const mcpAtlasTasks = await buildMcpAtlasTasks({ offline });  // 500 records, all runnable:false
allTasks.push(...mcpAtlasTasks);
```

The builder resolves its lock at `pty-harness/source-locks/mcp-atlas.lock.json` and its cache at
`$TUI_SIM_CORPUS_CACHE` (default `~/.cache/omega/tui-real-simulation/`); override with
`buildMcpAtlasTasks({ lockPath, cacheDir, offline })`.

## 2) batch-drive.mjs — oracle-chain branch + provisioning to add

Mirror the existing chain (`scoreWebArenaShoppingOracle` → `scoreTau2TelecomFixture` →
`evaluateSWEbenchEnvironment` → `evaluateTerminalBenchTask`). Because 0 tasks are runnable, the
family is excluded at selection time (section 3) and no graded run should reach here in anger.
Wire it anyway so a leaked task fails closed rather than silently passing, and add the model
isolation policy alongside the swe-bench / terminal-bench branches:

```js
import {
  evaluateMcpAtlasTask,
  isMcpAtlasTask,
  provisionMcpAtlasEnvironment,
  destroyMcpAtlasEnvironment,
} from "./mcp-atlas-environment.mjs";

// model isolation policy (mirror the isTerminalBenchTask branch):
if (isMcpAtlasTask(task)) {
  return { allowedTools: [...CORE_MODEL_TOOLS], browserOrigins: [], sandboxEnv: {} };
}

// oracle chain:
if (isMcpAtlasTask(task)) {
  // No official deterministic checker exists (judge-only). This returns
  // { kind:"mcp-atlas-check/v1", required:true, pass:false, blocked:true,
  //   blockedClass:"judge-only", ... } — an honest fail, never a simulated pass.
  const oracle = evaluateMcpAtlasTask(task, environment ?? { status: "unprovisioned" });
  evaluations.push(oracle);
}
```

Provisioning (only when a runnable path lands, or for explicit exploration): call
`provisionMcpAtlasEnvironment(task, workspace, { pull:true, allowBlockedProvision:true, envPassthrough:[...] })`
— it refuses non-runnable tasks fail-closed (`status:"blocked"`) unless `allowBlockedProvision`
is set, leases the digest-pinned `ghcr.io/scaleapi/mcp-atlas@sha256:…` image behind owned
nonce-labelled labels, and pairs with `destroyMcpAtlasEnvironment`. Until an official deterministic
checker exists, add **no** provisioning to the graded path: the family is excluded at selection.

## 3) select-batch.mjs — gradeability predicate (runnable:false excluded)

```js
/**
 * MCP-Atlas records are judge-only (no official deterministic checker); they
 * carry runnable:false until Scale ships a deterministic path. Mirror
 * terminalBenchTaskIsRunnable/sweBenchTaskIsGradeable.
 */
function mcpAtlasTaskIsRunnable(task) {
  if (String(task?.family ?? "") !== "mcp-atlas") return true;
  return task?.classification?.runnable === true;   // currently false for all 500 records
}
// ... in the eligibleTasks filter, alongside the other predicates:
if (requireRunnable && !mcpAtlasTaskIsRunnable(task)) return false;
```

(This exact predicate is replicated and asserted in `mcp-atlas-corpus.test.mjs` so the shipped
shape is proven without editing the read-only shared file.)

## 4) corpus-sources.lock.json fragment

```json
"mcpAtlas": {
  "lock": "pty-harness/source-locks/mcp-atlas.lock.json",
  "dataset": "ScaleAI/MCP-Atlas",
  "revision": "b5bcde2236c0b8772020e13dea4e481241e78677",
  "config": "default",
  "split": "train",
  "records": 500,
  "heldOut": { "records": 500, "enumerable": false, "reason": "held-out split" },
  "harness": {
    "repository": "https://github.com/scaleapi/mcp-atlas.git",
    "commit": "d01e9b590e931f877bc01565ab57d191603561f6",
    "checkout": "research/repos/mcp-atlas",
    "sandboxImage": "ghcr.io/scaleapi/mcp-atlas:1.2.6",
    "sandboxImageDigest": "sha256:62f5c3f208bee0790b3399f73203b622c434cd54a0adf946961cfbd81c196289"
  },
  "runtime": "mcp-atlas-sandbox-runtime/v1",
  "grading": "BLOCKED for deterministic local grading: only official scorer is LLM-as-judge claim coverage (services/scoring/score_claims.py). evaluateMcpAtlasTask fails closed with reason judge-only; no unofficial substitute grader wired.",
  "classification": { "runnable": 0, "judgeOnly": 500 }
}
```

## What would flip records runnable

MCP-Atlas would become gradeable here only if an **official deterministic checker** appears —
e.g. Scale releasing the internal tool-call/parameter/state diagnostics as a scored deterministic
path, or a claims→state-assertion export. A local trajectory/tool-call matcher against the
released `TRAJECTORY` column would be an **unofficial** grader (the paper documents TRAJECTORY as
diagnostics, not scoring), so it is deliberately **not** wired — that would violate "grading = the
official deterministic checker only." If such a path ships: implement it inside
`evaluateMcpAtlasTask` (return `pass` from the official check), flip `classification.runnable` in
the builder, rebuild, and the select-batch predicate admits the family automatically.

## Smoke evidence (no class-(a) task exists — reported precisely, never faked)

There is **no public deterministic MCP-Atlas task to smoke** (0 class-(a) tasks). The verifiable
grader-path evidence is:

- `node mcp-atlas-corpus.mjs` (offline, pinned cache) → **500 records, 0 runnable, 500 judge-only**;
  held-out 500 reported as non-enumerable.
- `evaluateMcpAtlasTask` on a ready environment → deterministic
  `{ kind:"mcp-atlas-check/v1", required:true, pass:false, blocked:true, blockedClass:"judge-only",
  error:"MCP-Atlas ships no official deterministic checker…" }`; identical inputs → identical
  verdict (tested); reference GTFA claims/trajectory never appear in the result (sentinel-tested).
- Sandbox provisioner exercised with a fake-docker runner: digest-pinned image, owned nonce labels,
  refuses non-runnable tasks fail-closed, refuses foreign containers on destroy (tested).
- `node --test mcp-atlas-corpus.test.mjs mcp-atlas-environment.test.mjs` → **20/20 pass, 0 skipped**
  (the real pinned-dataset build test ran: all 500 records built, 0 runnable, unique ids +
  material fingerprints, no turn leakage).

## Public-artifact safety

- Turn text = exactly the official `PROMPT`; `GTFA_CLAIMS` and `TRAJECTORY` never appear in
  model-visible text (sentinel-tested).
- `oracle` is a redacted operator-side marker (`operatorSide:true, redacted:true`); public
  projections must drop `mcpAtlas.oracleMaterial` exactly as they drop `swebench.testPatch`.
- Evaluation evidence carries `referenceValuesRedacted:true` and metadata counts only
  (claimCount, toolCallCount) — never claim or trajectory content (tested).
- `publicMcpAtlasReceipt` never carries claims, trajectory, or env-var values (tested).

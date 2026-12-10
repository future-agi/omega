# INTEGRATION — webvoyager (643 live-site web tasks, deterministic golden-answer subset)

Retained files:

- `pty-harness/webvoyager-corpus.mjs` — `buildWebVoyagerTasks()` → 643 normalized records
- `pty-harness/webvoyager-evaluator.mjs` — deterministic grader + gradeability predicate + flag-gated gold self-check
- `pty-harness/webvoyager-corpus.test.mjs`, `pty-harness/webvoyager-evaluator.test.mjs` — 23 tests, all passing
- `pty-harness/source-locks/webvoyager.lock.json` — pins repo commit + sha256 of both data files
- Dataset checkout: `research/repos/webvoyager` (git clone of `MinorJerry/WebVoyager` at `5a7896738c10bfb8b9edccce6bb0e0411f8ae569`, sibling of `research/repos/tau2-bench`; override root with `TUI_SIM_WEBVOYAGER_ROOT`)

Honest inventory (pinned, deterministic — asserted by tests):

- 643 records total; 143 carry a `type="golden"` official reference answer.
- **115 runnable:true** — golden reference parses into deterministic fact tokens AND survives the
  self-consistency gate (the reference text must pass its own matcher).
- **528 runnable:false**, each with the precise reason on the record (`runnableReason`):
  500 `type="possible"` (time-varying observations), 13 prose golden, 9 structured/formula golden
  that do not survive deterministic tokenization, 2 UI-action golden, and 1 each placeholder /
  dash-line / any-N-of / >12-fact compound — all ending "needs multimodal judge / open-ended".
- Google Flights contributes 0 runnable tasks (no golden references at all).

Grading is `evaluateWebVoyagerTask({ task, answer })`: normalized (NFKC, casefold,
punctuation→space) space-padded containment of every golden fact token in the agent's extracted
final answer; CJK tokens use raw containment. NO LLM judge anywhere in the runnable path.
Conservative by construction: paraphrases can false-fail; unrelated answers cannot false-pass.
Results carry ids/booleans/counts only — reference values never appear
(`evidence.referenceValuesRedacted: true`).

## 1) build-corpus-10k.mjs — builder registration

```js
import { WEBVOYAGER_LOCK_KEY, buildWebVoyagerTasks } from "./pty-harness/webvoyager-corpus.mjs";
```

Inside `buildCorpus`, after the Terminal-Bench 2.1 block and BEFORE the SWE-bench fill (so
webvoyager records displace ungradeable swe-bench-train filler while the total stays 10k), and add
`webvoyager: 0` to the `consumed` tally object:

```js
const webVoyagerSource = lock.sources[WEBVOYAGER_LOCK_KEY]; // "webvoyager"
if (webVoyagerSource !== undefined) {
  let acceptedWebVoyager = 0;
  for (const task of await buildWebVoyagerTasks()) {
    consumed.webvoyager += 1;
    if (add(task)) acceptedWebVoyager += 1;
  }
  if (acceptedWebVoyager !== webVoyagerSource.records) {
    throw new Error(`WebVoyager contributed ${acceptedWebVoyager}/${webVoyagerSource.records} materially distinct tasks`);
  }
}
```

`buildWebVoyagerTasks()` verifies its own family lock (`source-locks/webvoyager.lock.json`,
sha256 on both data files) and fails loud on drift; `corpus-sources.lock.json` only points at it
(fragment in section 4). If `validateLock` rejects unknown source keys, whitelist `"webvoyager"`.

NOTE on fingerprints: family `webvoyager` falls through to `genericProjection` in
`corpus-task-fingerprint.mjs` (covers turns/sourcePrompt/oracle). That is sufficient for identity
and duplicate collapse. Recommended (optional): add a `webVoyagerProjection` that also covers
`webvoyager.reference` + `webvoyager.matchTokens` so grading material is part of the material
fingerprint, mirroring `webArenaProjection`.

## 2) batch-drive.mjs — oracle-chain branch + provisioning

Import:

```js
import { evaluateWebVoyagerTask } from "./webvoyager-evaluator.mjs";
```

Provisioning: **none**. WebVoyager tasks run against the live public web — no docker factory, no
lease, no fixture, no reset. The agent session must have its browser tool and outbound network
enabled. Record timeout is already 230_000 (browser/longRunning parity with webarena).

Oracle chain: in the post-agent scoring chain (the `oracle = scoreTau2TelecomFixture(...) ?? ... ??
evaluateSWEbenchEnvironment(...)` expression, after the `evaluateTerminalBenchTask` branch), add:

```js
?? evaluateWebVoyagerTask({ task, answer: finalAnswer.answer })
```

`finalAnswer` is the existing `resolveExactFinalAnswer` result already used by the WebArena
string_match branch. The evaluator returns `undefined` for non-webvoyager tasks, and for
webvoyager tasks ALWAYS returns a required oracle result: fail-closed when the task is
runnable:false, when stored `matchTokens` drift from the reference, or when no final answer was
produced. Defense-in-depth: add `|| task?.family === "webvoyager"` to the guard that forces a
`benchmark-private-oracle/v1` fail-closed result when the chain yields no oracle, so webvoyager
can never fall through to generic (non-oracle) scoring.

## 3) select-batch.mjs — gradeability predicate

```js
import { webVoyagerEvaluatorSupport } from "./webvoyager-evaluator.mjs";

/**
 * WebVoyager tasks are gradeable only on the deterministic golden subset:
 * runnable:true stamped at corpus build AND the stored reference still
 * classifying as checkable (drift guard). runnable:false records are excluded.
 */
function webVoyagerTaskIsRunnable(task) {
  if (String(task?.family ?? "") !== "webvoyager") return true;
  return task.runnable === true && webVoyagerEvaluatorSupport(task).supported;
}
```

Add to the `eligibleTasks` filter alongside the other family predicates:

```js
if (requireRunnable && !webVoyagerTaskIsRunnable(task)) return false;
```

`toSpec` must carry the grading material to batch-drive. Add:

```js
function compactWebVoyagerMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  return meta; // entire block is execution+grading material (operator-side spec only, never public)
}
```

register it in `structuredMetadata` (`const webvoyager = compactWebVoyagerMeta(task.webvoyager);`
spread as `...(webvoyager !== undefined ? { webvoyager } : {})`), and in `toSpec` also carry the
classification flags:

```js
...(task.runnable !== undefined ? { runnable: task.runnable } : {}),
...(task.runnableReason !== undefined ? { runnableReason: task.runnableReason } : {}),
```

Fingerprint parity holds: `genericProjection` reads turns/sourcePrompt/oracle, which `toSpec`
already preserves, so the `selected task changed its material execution payload` check stays green.

PUBLIC-ARTIFACT SAFETY: `publicSelectedTask` in `public-selected-batch.mjs` is an allowlist, so by
default the whole `webvoyager` block (including `reference`, `referenceNotice`, `matchTokens`) is
already dropped from public artifacts — matching how swebench.testPatch is handled. If a public
webvoyager projection is wanted, allowlist ONLY `siteName`, `siteSlug`, `sourceId`, `startUrl`,
`runtime`, `contentSha256` (the contentSha256 hashes public material only: question + site + URL —
never the reference). `webvoyager.reference`, `webvoyager.referenceNotice`, and
`webvoyager.matchTokens` are operator-side and must never cross the public boundary.

## 4) corpus-sources.lock.json fragment

```json
"webvoyager": {
  "repository": "https://github.com/MinorJerry/WebVoyager.git",
  "commit": "5a7896738c10bfb8b9edccce6bb0e0411f8ae569",
  "checkout": "research/repos/webvoyager",
  "records": 643,
  "runnableRecords": 115,
  "runtime": "webvoyager-live-web-runtime/v1",
  "grading": "deterministic normalized golden fact-token match (official GPT-4V judge deliberately not used)",
  "lock": "pty-harness/source-locks/webvoyager.lock.json"
}
```

## CAVEAT — weakest-determinism family (accept deliberately, per CORPUS-REBUILD Tier 2)

Tasks run against **live public websites**. Two distinct hazards:

1. **Live-site drift**: golden answers were annotated in early 2024. Site content changes
   (pricing, rosters, model listings, UI copy), so an agent can answer today's site correctly and
   still fail against the pinned reference — or a task flow can be dead entirely. Grading is
   deterministic *against the pinned reference*, not against live truth. Treat webvoyager failures
   as needing forensics (compare the agent's cited on-site evidence with the reference) before
   attributing them to the agent; expect the pass ceiling on this family to be below 100% even for
   a perfect agent. Wolfram Alpha / arXiv / Cambridge Dictionary / Google Search subsets are the
   most drift-resistant; ESPN / GitHub / Huggingface golden facts (weights, prices, model sizes)
   are the most drift-prone.
2. **Non-reproducible page state**: geolocation, A/B tests, consent walls, and bot detection can
   change what the agent sees per run. There is no container reset; runs are not bit-reproducible
   even when graded deterministically.

## Verification receipts (2026-07-12)

- `node --check` clean on all 4 family files.
- `node --test webvoyager-evaluator.test.mjs webvoyager-corpus.test.mjs` → **23/23 pass**.
- Gold smoke (flag-gated `runWebVoyagerGoldCheck`, real pinned data): **115/115** runnable tasks
  pass their own golden reference AND fail the nonsense negative control.
- Real-record synthetic pair (`webvoyager-github-3`, golden "48GB"): known-good answer → pass:true;
  known-bad ("64GB") → pass:false; serialized result contains no reference text.
- No live-agent run was executed (live-web run belongs to the batch loop, not corpus build);
  nothing here is a claim about live pass rates.

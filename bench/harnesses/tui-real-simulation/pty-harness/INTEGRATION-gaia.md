# INTEGRATION — gaia (GAIA validation, browser/research)

Family: `gaia` — GAIA validation split (`gaia-benchmark/GAIA`, config `2023_all`, split `validation`,
**165 tasks with public gold answers**; the test split's golds are private and excluded by design).

Retained files:

- `pty-harness/gaia-corpus.mjs` — `buildGaiaTasks()` (async) → 165 normalized records, ids
  `gaia-validation-<task_id>`. Also exports `gaiaTaskIsRunnable`, `resolveGaiaAttachment`,
  `GAIA_FAMILY`, `GAIA_LOCK_KEY` (`"gaia-validation"`), `GAIA_WORKSPACE_ATTACHMENT_DIR`
  (`"attachments"`), `GAIA_ORACLE_KIND`, `GAIA_TIMEOUT_MS` (230000).
- `pty-harness/gaia-evaluator.mjs` — deterministic grader
  `evaluateGaiaAnswer(task, rawAnswer)` → `{ kind: "gaia-question-scorer/v1", required: true, pass,
  evidence }`. Also exports `isGaiaTask`, `questionScorer`, `extractGaiaFinalAnswer`,
  `GAIA_SCORER_KIND`, `GAIA_SCORER_SOURCE`.
- `pty-harness/gaia-single-run-receipt.mjs` — fail-closed, payload-free receipt for exactly one
  frozen spec and one result envelope. It regenerates the locked cohort, compares the complete
  model-visible task policy, regrades every admissible answer locally, requires the declared
  provider/model/effort route plus one uniform pinned build from a clean Git commit, and binds the
  complete transitive `@omega/cli` runtime-dist closure (including browser-tools-provider) and
  launcher. It reports correctness, strict tool-cap activity, wall time, and TUI reliability
  separately.
- `pty-harness/gaia-corpus.test.mjs`, `pty-harness/gaia-evaluator.test.mjs` — 17 tests
  (scorer tests are all **synthetic** Q/A exercising the number / list / string branches; the two
  corpus tests read the locally-staged snapshot, never fixture-embedded golds).
- `pty-harness/source-locks/gaia-validation.lock.json` — pinned source (HF dataset revision +
  metadata.parquet sha256 + per-attachment sha256 + scorer.py pin).

## Dataset status — ACQUIRED (gated, pinned)

GAIA is an HF **gated** dataset (agree-and-access). Restaging requires an
authenticated account whose access request has been accepted. The source is pinned
to revision `682dd723ee1e1697e00360edccf2366dc8418dd9`. Operator-side staging lives
under the corpus cache:

```
~/.cache/omega/tui-real-simulation/gaia-validation-682dd723ee1e1697e00360edccf2366dc8418dd9/
  metadata.json                (165 rows, sorted-JSON of 2023/validation/metadata.parquet;
                                sha256 183f761829f8f383578d8f1a440676cc859cba8fc60e02012241257b954a7d28;
                                re-pinned 2026-08-22: re-derived from the official gated parquet
                                verified byte-exact against source.parquet.sha256 d9141bad… —
                                the original staging machine's metadata.json was unrecoverable)
  attachments/                 (38 unique attachment blobs, each pinned by sha256 in the lock)
  attachments.sha256.json
```

`buildGaiaTasks()` re-verifies the metadata sha256 and every attachment sha256 on each build and
fails loud on drift, missing files, duplicate ids/fingerprints, or a row count ≠ 165. If the cache
is absent on another machine, re-stage per `stagingInstructions()` (read the pinned
`2023/validation/metadata.parquet` into `metadata.json` as a sorted JSON array and copy the
validation attachment blobs) — this requires an HF token whose GAIA access grant is accepted.

## Grading — official deterministic scorer, NO LLM judge

Grading is a **line-faithful JS port of the official GAIA `question_scorer`**
(`gaia-evaluator.mjs`):

- source: `https://huggingface.co/spaces/gaia-benchmark/leaderboard/blob/9f133d71362e77b3539f1514f31b9c101a545fec/scorer.py`
- space revision `9f133d71362e77b3539f1514f31b9c101a545fec`, `scorer.py` sha256
  `0d44c07f3046eec521697c22e3eaca8719cc81e422a8eaf32695c5f22bdac6e2` (verified byte-for-byte at
  integration time; also pinned in the lock's `scorer` block and cross-checked by the builder's
  `validateGaiaSourceLock`).

Three branches, exactly as upstream: (1) ground truth parses as a Python `float` → numeric
equality after stripping `$ % ,`; (2) ground truth contains `,`/`;` → element-wise list compare
(numbers numerically, strings normalized **keeping** punctuation), lengths must match; (3) otherwise
normalized string equality (whitespace removed, lowercased, ASCII punctuation stripped). The port
mirrors Python edge cases (`nan != nan`, `inf`, `1_000` underscores, unicode `\s`,
unparseable-number → `+inf` sentinel).

**Answer protocol**: turn text ends with the official "FINAL ANSWER: [...]" formatting rules
(`gaiaAnswerProtocol()`, scoring protocol, not answer material). `evaluateGaiaAnswer` extracts what
follows the last `FINAL ANSWER:` marker before scoring.

**Live-web drift caveat**: the scorer is fully local and deterministic, but answers are researched
from the live web at run time. Failures on stale-world questions must be triaged as drift, not
grader bugs.

**Oracle discipline**: the gold answer lives ONLY in each record's redacted operator-side
`oracle.finalAnswer` block (`operatorSide:true, redacted:true`). Model-visible turn text = question
+ fixed protocol scaffold + (when present) an `attachments/<file>` pointer; annotator walkthrough
"Steps" (which spell out the answer) are dropped entirely. Evidence carries
`referenceValuesRedacted:true` + a sha256 of the gold, never the gold itself. Do NOT add
`gaia`/`evaluator`/`oracle` to any public allowlist (`public-selected-batch.mjs` is an allowlist,
so they never cross the public boundary by default).

## 1. build-corpus-10k.mjs — import + call

Import (top, with the other pty-harness imports):

```js
import { buildGaiaTasks, GAIA_LOCK_KEY } from "./pty-harness/gaia-corpus.mjs";
```

In `buildCorpus()`, after the Terminal-Bench block and BEFORE the SWE-bench fill loop (same
displacement rationale as Terminal-Bench / SWE-Bench-Verified / BrowseComp: gradeable research
tasks displace ungradeable swe-bench-train filler while the total stays 10k). Note
`buildGaiaTasks` is **async** and takes an options object (not `(root, source)`), and reads its own
family lock:

```js
const gaiaSource = lock.sources[GAIA_LOCK_KEY];
if (gaiaSource !== undefined) {
  let acceptedGaia = 0;
  for (const task of await buildGaiaTasks({ cacheDir, env: process.env })) {
    consumed.gaia = (consumed.gaia ?? 0) + 1;
    if (add(task)) acceptedGaia += 1;
  }
  if (acceptedGaia !== gaiaSource.records) {
    throw new Error(`GAIA contributed ${acceptedGaia}/${gaiaSource.records} materially distinct tasks`);
  }
}
```

Add `gaia: 0` to the `consumed` initializer, and (optionally) surface the family in the summary
`sources` object mirroring the terminal-bench entry:

```js
...(lock.sources[GAIA_LOCK_KEY] !== undefined
  ? { gaia: { records: lock.sources[GAIA_LOCK_KEY].records, revision: lock.sources[GAIA_LOCK_KEY].revision } }
  : {}),
```

GAIA records use the **generic** `material-execution-v2` projection. That historical projection
selects `sourcePrompt` when present; it does not additionally bind `turns` or timeout policy. The
165 records remain materially distinct, but that digest alone is not sufficient to prove a
uniform replay policy. `gaia-single-run-receipt.mjs` therefore compares each supplied task, minus
only its evidence fingerprint block, with a freshly regenerated locked task. A changed turn,
timeout, attachment binding, evaluator, or any other task field fails the receipt even if the
altered record was re-fingerprinted.

## 2. batch-drive.mjs — provisioning + oracle chain

Import:

```js
import { evaluateGaiaAnswer, isGaiaTask, GAIA_SCORER_KIND } from "./gaia-evaluator.mjs";
import { resolveGaiaAttachment, GAIA_WORKSPACE_ATTACHMENT_DIR } from "./gaia-corpus.mjs";
```

**Provisioning** — no container/lease. The only setup is staging the attachment (38 of 165 tasks
have one) into the agent workspace at `attachments/<fileName>`. Add a branch in the per-task setup
block, next to the `task.seed` cpSync (around line 1332) and the terminal-bench provisioning branch
(around line 1364). Fail **closed** (`recordSetupFailure` + `continue`) so a missing/drifted
attachment never runs blind:

```js
if (isGaiaTask(task) && typeof task.gaia?.fileName === "string" && task.gaia.fileName.length > 0) {
  try {
    const resolved = resolveGaiaAttachment(task); // verifies staged file against its locked sha256
    const dest = resolve(workspace, GAIA_WORKSPACE_ATTACHMENT_DIR, task.gaia.fileName);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(resolved.path, dest);
  } catch (error) {
    recordSetupFailure(task, "gaia-attachment-unavailable", "fixtureError",
      error instanceof Error ? error.message : String(error));
    continue;
  }
}
```

(`dirname` is already imported from `node:path`; `cpSync`/`mkdirSync` are already in use here.)
Text-only GAIA tasks (127 of 165) need zero provisioning.

**Oracle chain** (the `scoreTau2TelecomFixture(...) ?? …` expression around line 1630): add one
branch. `evaluateGaiaAnswer` returns `undefined` for non-GAIA tasks, so placement is cosmetic; put
it after the terminal-bench branch and before the SWE-bench branch. It does its own
`FINAL ANSWER:` extraction, so pass the full assistant answer:

```js
      ?? evaluateGaiaAnswer(task, finalAnswer.answer)
```

**Catch fallback** (line 1644) — extend the family predicate so a thrown GAIA evaluation yields a
required `pass:false` oracle instead of an ungraded run:

```js
    oracle = task?.family === "webarena" || isGaiaTask(task) || isTerminalBenchTask(task) || /^swe-bench/i.test(String(task?.family ?? ""))
      ? { kind: isGaiaTask(task) ? GAIA_SCORER_KIND : "benchmark-private-oracle/v1", required: true, pass: false, error: … }
      : undefined;
```

Spec-field mapping consumed at runtime:

| record field                         | runtime consumer                                         |
|--------------------------------------|----------------------------------------------------------|
| `family` (`gaia`)                    | `isGaiaTask` predicate                                   |
| `turns[0]`                           | model-visible question + protocol + attachment pointer  |
| `gaia.fileName` / `fileSha256`       | attachment staging + `resolveGaiaAttachment` hash gate  |
| `gaia.level`                         | evaluator evidence (`level`)                            |
| `oracle.finalAnswer` (redacted)      | `evaluateGaiaAnswer` gold (operator-side only)          |
| `timeout` (230000) / `longRunning`   | select-batch `timeoutFor` (research budget)             |

## 3. select-batch.mjs — gradeability predicate

Import:

```js
import { gaiaTaskIsRunnable } from "./gaia-corpus.mjs";
```

Predicate (mirrors `terminalBenchTaskIsRunnable`): a GAIA record is runnable iff its operator-side
gold is a non-empty string AND its attachment (if any) is staged with the locked content hash.
`gaiaTaskIsRunnable` returns `true` for non-GAIA tasks, so it composes with the other gates. Add to
the `eligibleTasks` filter (around line 165) alongside the other `requireRunnable` gates:

```js
  if (requireRunnable && !gaiaTaskIsRunnable(task)) return false;
```

With the cache present all 165 are runnable; without a staged attachment the 38 attachment tasks
are correctly excluded rather than run blind (the runnable-count self-check in `gaia-corpus.mjs`
prints `runnable: 165` when the cache is present).

**Metadata projection** — add `compactGaiaMeta` so the `gaia` block travels with the spec (runtime
staging + evaluator evidence need `gaia.fileName`/`fileSha256`/`level`):

```js
function compactGaiaMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const output = Object.fromEntries(
    ["taskId", "level", "fileName", "fileWorkspacePath", "fileSha256", "sourceFilePath"]
      .map((key) => [key, meta[key]]).filter(([, value]) => value !== undefined),
  );
  return Object.keys(output).length > 0 ? output : undefined;
}
```

Then in `structuredMetadata(task)` add `const gaia = compactGaiaMeta(task.gaia);` and spread
`...(gaia !== undefined ? { gaia } : {})`. `toSpec` already passes `oracle`, `evaluator`, `turns`,
and `sourcePrompt` through, and the generic material projection ignores the `gaia` block, so the
existing `materialTaskFingerprint(spec) === materialTaskFingerprint(task)` assertion in `toSpec`
holds unchanged. Category `browser`, `timeout: 230000`, `longRunning: true` (matches `timeoutFor`).

## 4. corpus-sources.lock.json — fragment

Add under `"sources"` (pointer + count gate; the authoritative pin lives in the family lock):

```json
"gaia-validation": {
  "lock": "pty-harness/source-locks/gaia-validation.lock.json",
  "dataset": "gaia-benchmark/GAIA",
  "revision": "682dd723ee1e1697e00360edccf2366dc8418dd9",
  "split": "validation",
  "config": "2023_all",
  "records": 165,
  "gated": true,
  "grading": "official GAIA question_scorer port (gaia-question-scorer/v1), deterministic number/list/string match — NO LLM judge; live-web answer-drift caveat",
  "runtime": "gaia-task-runtime/v1"
}
```

(and update `corpus.records` in the aggregate corpus accounting.)

## Verification receipts (2026-07-12)

- `node --check` clean on all four family files.
- `node --test gaia-evaluator.test.mjs` → **10/10 pass, 0 fail** (all synthetic scorer pairs,
  incl. "port is verdict-identical to the official scorer.py").
- `node --test gaia-corpus.test.mjs` → **7/7 pass, 0 fail** (real staged build of exactly 165
  records, level split `{1:53, 2:86, 3:26}`, 38 attachments all hash-matched, 165 unique material
  fingerprints, no gold leak in turn scaffold, gradeability predicate).
- **Port parity proof**: fetched the official `scorer.py` at the pinned revision → sha256 matches
  the lock (`0d44c07f…`); ran a 39-case synthetic differential (numbers, lists, strings, `nan`/
  `inf`, underscores, unicode whitespace, hex-not-float, punctuation-retaining lists) through the
  real Python `question_scorer` and the JS port → **39/39 identical verdicts, 0 mismatches**.
- **Real end-to-end grading smoke** (`TUI_SIM_GAIA_GOLD=1 node gaia-corpus.mjs --gold-self-check`):
  builds all 165 real records, then grades each — known-good (gold formatted as
  `FINAL ANSWER: <gold>`) **165/165 pass**; known-bad (`FINAL ANSWER: omega-known-wrong-…`)
  **165/165 fail**; branch coverage `{ string: 69, number: 76, list: 20 }`; no gold content in any
  serialized evidence. This is real deterministic grading, not a simulated pass.

## Sealed single-run accuracy receipt

Do not combine lane files, select latest attempts, or union historical passes and call the result
accuracy. A GAIA accuracy claim must come from one fresh result envelope containing exactly one
row for every frozen task. Provider or execution failures remain failed rows; they are never
dropped from the denominator. The stricter promotion decision additionally requires complete TUI,
tool-cap, and wall-clock telemetry with no provider, execution, UI-completion, or cap-denial
failures. Canonical correctness is only the pinned GAIA scorer over a fresh accepted attempt with
complete TUI evidence; reconstructed capability evidence remains diagnostic and never changes the
GAIA numerator.

Run the gate against the owner-only result (the public projection intentionally omits evidence the
gate requires):

```bash
node bench/harnesses/tui-real-simulation/pty-harness/gaia-single-run-receipt.mjs \
  --spec /absolute/path/to/frozen-gaia-spec.json \
  --result /absolute/path/to/fresh-run/.private/result.json \
  --backend codex \
  --model gpt-5.6-terra \
  --effort xhigh \
  --max-tool-calls 32 \
  --target-accuracy 0.95 \
  --out /absolute/path/to/gaia-single-run-receipt.json
```

The route arguments are declarations, not labels: every result row must match them exactly.
`OMEGA_MAX_TOOL_CALLS_PER_TURN` is intrinsically a per-submitted-turn control. It is a whole-task
cap only in the strict single-prompt topology (`TUI_SIM_STRICT_TASK_TOOL_CAP=1`, enforcing guard,
continuations/finalization disabled, active schedules refused) because that topology shares one
ledger across root, member, and background runtimes and emits the task-wide witness required by
this receipt. `--max-tool-calls` must exactly match that witness; a missing/malformed witness or any
denied over-cap tool result blocks promotion.

The harness continuation zeros do not disable same-turn TUI audit passes. One submitted-turn
post-answer audit budget admits at most two audit model calls and 54,000 serialized context
characters; failed audit calls consume it. It does not count provider-recovery passes, and an
explicit `/continue` is a separate submitted turn with its own budget. Later advisory gates preserve
the current draft with one visible exhaustion receipt; a mandatory correctness gate such as computed
result fidelity fails the turn after its visible receipts instead of accepting a known mismatch. Set
`OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS=0` to disable those internal passes or `=1` to lower the
ceiling; values above two cannot raise it. The sealed replay sets `=2` explicitly so this latency
boundary is reproducible.

Run the campaign from a clean, commit-addressed build with `OMEGA_BIN` set to the absolute canonical
entrypoint, `/absolute/clean/omega/packages/cli/dist/index.js` (the harness launches a non-executable
JS entrypoint through its current Node binary). A symlink resolving exactly to that entrypoint is
also bindable; an arbitrary nearby or pnpm shell wrapper is not execution proof and fails closed.
Immediately before each child spawn and again after it settles, the harness freshly measures the
commit, clean-source state, canonical launcher, and recursive digest of every transitive workspace
package's `dist`. The row carries the pre-spawn build only when the post-settle digest matches;
dirty, drifted, incomplete, unbound, or mixed build evidence fails the receipt.

The command exits zero only when the sealed run is structurally valid, reaches at least 157/165,
and passes the reliability gate. Its JSON contains hashes and aggregates only: no task ids,
prompts, answers, reference answers, per-task verdicts, artifact paths, or raw tool arguments.

Focused verification:

```bash
node --test \
  bench/harnesses/tui-real-simulation/pty-harness/build-provenance.test.mjs \
  bench/harnesses/tui-real-simulation/pty-harness/gaia-single-run-receipt.test.mjs
```

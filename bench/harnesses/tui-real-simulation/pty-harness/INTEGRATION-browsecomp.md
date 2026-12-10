# INTEGRATION — browsecomp (BrowseComp, OpenAI web-research)

Retained files:

- `pty-harness/browsecomp-corpus.mjs` — `buildBrowseCompTasks()` -> 1,266 normalized records.
- `pty-harness/browsecomp-evaluator.mjs` — deterministic grader `evaluateBrowseCompTask()` -> `{ kind: "browsecomp-exact-match/v1", required: true, pass, evidence }`.
- `pty-harness/browsecomp-corpus.test.mjs`, `pty-harness/browsecomp-evaluator.test.mjs` — 24 tests, all synthetic pairs.
- `pty-harness/source-locks/browsecomp.lock.json` — pinned source (CSV sha256 + simple-evals commit).

Dataset: `openai/simple-evals` BrowseComp test set,
`https://openaipublic.blob.core.windows.net/simple-evals/browse_comp_test_set.csv`
(sha256 `7b24471cd5b3eb2a46830a14802b5c029ea62f488ff75a0f88af7923d1454abf`, 1,266 rows),
cached at `~/.cache/omega/tui-real-simulation/browsecomp-7b24471cd5b3.csv`. Decode scheme
pinned against `openai/simple-evals@652c89d0ca9df547706735883097e9537d40dc47`
`browsecomp_eval.py` (sha256 `0bfb33cfdf5fa0e0d7da48068cc86c5a22acc755979be4a2b46f8a821cc44b74`).

## Grading substitution (deliberate, must stay documented)

Official BrowseComp scoring is an **LLM judge**. Because gold answers are short and exact,
this family substitutes a **deterministic normalized exact-match** grader
(`browsecomp-exact-match/v1`, normalization `browsecomp-normalization/v1`: NFKC -> quote/dash
unification -> diacritic strip -> lowercase -> `&`->`and` -> SQuAD-style punctuation deletion with
decimal points preserved -> article removal -> whitespace collapse; plus exact-value numeric
equivalence for single-number answers). It is strictly harsher than the official judge on
paraphrases and approximate numerics — scores are a lower bound on official scores. NO LLM judge
anywhere in this family.

**Live-web drift caveat**: grading is deterministic against the pinned 2025 annotation, but tasks
are answered from the live web — the world may have changed since the golds were written. Failures
on stale-world questions are expected and must be triaged as drift, not grader bugs.

**Oracle discipline**: golds live in records ONLY in the official XOR-encrypted form
(`browsecomp.answerEncrypted` + `browsecomp.canary`), decoded operator-side at grade time.
Turn text = upstream question + fixed answer-format guidance, nothing else. Evaluation evidence
carries `referenceValuesRedacted: true` and never the gold. The public selected-task projection
(`public-selected-batch.mjs`) is an allowlist, so `browsecomp`/`evaluator`/`oracle` blocks never
cross the public boundary; do NOT add those fields to any public allowlist.

## Grading-integrity hardening (2026-07-13)

Two operator-side changes closed a false-negative in the deterministic grader; neither
loosens exact-match for the normal case (a genuinely wrong answer still fails).

### (a) Hyphen/dash are separators, not deletions

`browsecomp-normalization/v1` previously mapped Unicode dashes to an ASCII hyphen and then
let SQuAD-style punctuation deletion DELETE it, fusing tokens: `"Marie-Anne"` → `"marieanne"`,
which failed to match the equivalent spaced variant `"Marie Anne"` → `"marie anne"`. The
normalization now maps the ASCII hyphen-minus AND every Unicode dash (`-`, `‐`–`―`,
`−`) to a single space **before** punctuation deletion, so all name-separator variants
normalize identically. This is a general separator rule — no name is special-cased. Verified:
all 1,265 graded golds still self-pass; a different name still fails.

### (b) Contested-gold registry (`BROWSECOMP_CONTESTED_GOLD`)

A general operator-side table (in `browsecomp-evaluator.mjs`) for tasks whose PINNED gold is a
drifted/contested annotation disagreeing with the dominant authoritative live-web sources. Since
the family answers from the LIVE web, a stale annotation must not score a correct answer as a
failure. Modes: `"excluded"` (dropped from graded batches via `browseCompTaskIsGradeable` → false;
neither pass nor fail) and `"alias"` (accept operator-supplied alias answers, stored ONLY in the
official XOR-encrypted form, decoded operator-side, never emitted). No answer plaintext lives in
the table, evidence, or any model-visible surface — evidence carries booleans/counts only.
Documented bypass flag `TUI_SIM_BROWSECOMP_IGNORE_CONTESTED=1` re-grades strictly against the
pinned gold (used to reproduce the contested failure during audit). The `--gold-check` self-check
skips excluded records and reports them separately (`graded`/`excluded`), so the gate stays honest.

**Contested entry — `browsecomp-150`** (recorded by the 2026-07-13 grading-integrity re-audit):
the pinned gold is a drifted/contested single-source (IMDb) personal-name variant. The dominant
authoritative live-web sources — en/fr Wikipedia biography and Wikidata birth-name property
**P1477** — agree on a different spelling that is byte-identical to the model's answer. The
re-audit proved this is NOT a capability miss; the pinned IMDb variant is the outlier. Marked
`mode: "excluded"` so a correct live-web answer is not counted as a model failure. The disputed
name is deliberately **not** written in the registry, this doc, or anywhere model-visible;
evidence is source pointers only.

## 1. build-corpus-10k.mjs — builder registration

Import (top of file, with the other pty-harness imports):

```js
import { buildBrowseCompTasks, BROWSECOMP_LOCK_KEY } from "./pty-harness/browsecomp-corpus.mjs";
```

In `buildCorpus()`, after the Terminal-Bench block and BEFORE the SWE-bench fill (same
displacement rationale: 1,266 gradeable research tasks displace ungradeable swe-bench-train
filler while the total stays 10k):

```js
const browseCompSource = lock.sources[BROWSECOMP_LOCK_KEY];
if (browseCompSource !== undefined) {
  let acceptedBrowseComp = 0;
  for (const task of await buildBrowseCompTasks({ cacheDir, offline })) {
    consumed.browsecomp = (consumed.browsecomp ?? 0) + 1;
    if (add(task)) acceptedBrowseComp += 1;
  }
  if (acceptedBrowseComp !== browseCompSource.records) {
    throw new Error(`BrowseComp contributed ${acceptedBrowseComp}/${browseCompSource.records} materially distinct tasks`);
  }
}
```

Note `buildBrowseCompTasks` reads its own family lock
(`pty-harness/source-locks/browsecomp.lock.json`); the corpus-sources entry (item 4) is the
pointer + count gate. Records use the generic material-fingerprint projection (`evaluator` +
`oracle` + prompt cover the grading identity), so no change to
`corpus-task-fingerprint.mjs` is needed.

## 2. batch-drive.mjs — oracle-chain branch + provisioning

Provisioning: NONE. BrowseComp is a live-web research family — no container lease, no fixture
service. The agent answers from the TUI's own browser/web access; the task record carries no
runtime beyond the turn. (`materializeTaskFixture` generic path already handles it.)

Import:

```js
import { evaluateBrowseCompTask, isBrowseCompTask, BROWSECOMP_EXACT_MATCH_KIND } from "./browsecomp-evaluator.mjs";
```

Oracle chain (the `scoreTau2TelecomFixture(...) ?? ...` expression around line 1630): add one
branch — it grades the same `finalAnswer.answer` the WebArena official evaluator uses:

```js
      ?? evaluateBrowseCompTask(task, { answer: finalAnswer.answer })
```

(place it after `evaluateTerminalBenchTask(...)`, before `evaluateSWEbenchEnvironment(...)`;
every branch returns `undefined` for other families, so order is cosmetic).

In the `catch` fallback that wraps oracle errors into a required failing oracle, extend the
family predicate so a thrown BrowseComp evaluation still yields `pass:false` rather than an
ungraded run:

```js
    oracle = task?.family === "webarena" || isBrowseCompTask(task) || isTerminalBenchTask(task) || /^swe-bench/i.test(...)
```

(optionally use `{ kind: BROWSECOMP_EXACT_MATCH_KIND, ... }` when `isBrowseCompTask(task)`).

## 3. select-batch.mjs — gradeability predicate

Import:

```js
import { browseCompTaskIsGradeable, isBrowseCompTask } from "./browsecomp-evaluator.mjs";
```

Predicate (mirrors `terminalBenchTaskIsRunnable`): a BrowseComp record is runnable iff its
official encrypted gold decodes (with its canary) to text that survives normalization non-empty.
All 1,266 pinned records satisfy this today; `runnable:false` records cannot occur from this
build but the predicate keeps drifted/tampered corpora out of graded batches.

```js
function browseCompTaskIsRunnable(task) {
  if (!isBrowseCompTask(task)) return true;
  return browseCompTaskIsGradeable(task);
}
```

Add to the `eligibleTasks` filter alongside the other runnable gates:

```js
  if (requireRunnable && !browseCompTaskIsRunnable(task)) return false;
```

And extend `structuredMetadata`/`toSpec` so the grading material travels with the spec (the
evaluator needs `browsecomp.answerEncrypted` + `browsecomp.canary` at grade time):

```js
function compactBrowseCompMeta(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const output = Object.fromEntries(
    ["rowIndex", "topic", "answerEncrypted", "canary", "goldSha256"]
      .map((key) => [key, meta[key]])
      .filter(([, value]) => value !== undefined),
  );
  return Object.keys(output).length > 0 ? output : undefined;
}
```

then in `structuredMetadata(task)` add `const browsecomp = compactBrowseCompMeta(task.browsecomp);`
and spread `...(browsecomp !== undefined ? { browsecomp } : {})`. The generic material projection
ignores the `browsecomp` block, so the existing `toSpec` fingerprint-stability assertion holds
unchanged.

Category note: records are `category: "research"`, which is already first in the select-batch
category rotation; `timeout: 230000`, `longRunning: true` (matches `timeoutFor`).

## 4. corpus-sources.lock.json fragment

Add under `"sources"`:

```json
"browsecomp": {
  "lock": "pty-harness/source-locks/browsecomp.lock.json",
  "dataset": "openai/simple-evals",
  "subset": "browse_comp_test_set.csv",
  "datasetUrl": "https://openaipublic.blob.core.windows.net/simple-evals/browse_comp_test_set.csv",
  "csvSha256": "7b24471cd5b3eb2a46830a14802b5c029ea62f488ff75a0f88af7923d1454abf",
  "records": 1266,
  "grading": "deterministic normalized exact-match (browsecomp-exact-match/v1) — DELIBERATE substitution for the official LLM judge; live-web answer-drift caveat",
  "runtime": "browsecomp-task-runtime/v1"
}
```

(and update `corpus.records` in the aggregate corpus accounting).

## Verification receipts (2026-07-12)

- `node --test browsecomp-evaluator.test.mjs browsecomp-corpus.test.mjs` -> 24/24 pass.
- `node browsecomp-corpus.mjs --offline` -> 1,266 records, ids `browsecomp-0` … `browsecomp-1265`.
- `node browsecomp-corpus.mjs --offline --gold-check` (flag-gated) -> 1266/1266 golds pass their
  own grading through the full extraction+normalization pipeline.
- End-to-end smoke on 5 real records (rows 0/199/633/1000/1265): known-good (decoded gold phrased
  as an agent response) 5/5 pass; known-bad 5/5 fail; 0 gold leaks in serialized evidence.

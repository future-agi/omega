# INTEGRATION — swe-bench-verified

Family: `swe-bench-verified` — SWE-Bench Verified (princeton-nlp/SWE-bench_Verified, test split,
500 human-validated instances). Builder: `pty-harness/swe-bench-verified-corpus.mjs`
(`buildSweBenchVerifiedTasks()` → 500 records, ids `swe-bench-verified-<instance_id>`).
Source lock: `pty-harness/source-locks/swe-bench-verified.lock.json`
(revision `c104f840cc67f8b6eec6f759ebc8b2693d585d4a`, test parquet sha256
`a45b1fe4e2f0c8390b2b2938ac83e92ed5979000856808f3679c07812e9e6dcd`).
Cache: `~/.cache/omega/tui-real-simulation/swebench-verified-<revision>-test{-<offset>.json,.parquet}`
(family-distinct stems; can never shadow the existing `swebench-<revision>-…` cache).

Design decision: records are shaped so the EXISTING SWE-bench runtime
(`swebench-environment.mjs`) provisions and grades them with **zero evaluator changes**. Every
shared-file guard already keys on `/^swe-bench/i` + the `swebench` metadata block
(`isSWEbenchTask`), which `swe-bench-verified` matches by construction.

Verified end-to-end 2026-07-13 (real smoke, instance `django__django-16485`, sandbox image
`omega-tui-sim-model-sandbox-amd64:b03520f8bfe51d20`): dry provision validates/normalizes the
select-batch spec projection; real provision reaches `status:"ready"` under the official pinned
TestSpec (`official-testspec-docker`, Python 3.11 conda env + `pip install -e .`);
`evaluateSWEbenchEnvironment` returns `pass:false` on the unmodified checkout and `pass:true`
after the official gold patch — see smoke section at the bottom.

## 1. build-corpus-10k.mjs — import + call

Add the import next to the terminal-bench import block:

```js
import { buildSweBenchVerifiedTasks } from "./pty-harness/swe-bench-verified-corpus.mjs";
```

In `buildCorpus()`, insert the family **after the Terminal-Bench block and BEFORE the
`lock.sources.swebench` fill loop** (ordering is load-bearing — see "dedup interplay" below):

```js
// SWE-Bench Verified is added before the SWE-bench fill so its 500 human-validated
// records win material-fingerprint dedup against their swe-bench test-split twins
// and displace ungradeable swe-bench-train filler while the total stays 10k.
const sweBenchVerifiedSource = lock.sources["swe-bench-verified"];
if (sweBenchVerifiedSource !== undefined) {
  let acceptedSweBenchVerified = 0;
  consumedSweBenchVerified: {
    const verifiedTasks = await buildSweBenchVerifiedTasks({
      lockPath: resolve(here, "pty-harness", "source-locks", sweBenchVerifiedSource.lock),
      cacheDir,
      offline,
    });
    for (const task of verifiedTasks) {
      consumed.sweBenchVerified += 1;
      if (add(task)) acceptedSweBenchVerified += 1;
    }
  }
  if (acceptedSweBenchVerified !== sweBenchVerifiedSource.records) {
    throw new Error(
      `SWE-Bench Verified contributed ${acceptedSweBenchVerified}/${sweBenchVerifiedSource.records} materially distinct tasks`,
    );
  }
}
```

Also: add `sweBenchVerified: 0` to the `consumed` initializer, and surface the family in the
summary `sources` object:

```js
...(lock.sources["swe-bench-verified"] !== undefined
  ? {
      "swe-bench-verified": {
        lock: lock.sources["swe-bench-verified"].lock,
        records: lock.sources["swe-bench-verified"].records,
      },
    }
  : {}),
```

If `validateLock` should also guard the new key (recommended, mirroring the terminal-bench
guard), validate via the builder's own exported `validateSweBenchVerifiedLock` against the
family lock file the fragment points at.

### Dedup interplay with the existing swe-bench family (MUST READ)

`materialTaskFingerprint`'s `sweBenchProjection` hashes
`sourcePrompt + repo + baseCommit + environmentSetupCommit + version + failToPass + passToPass
+ testPatch` — NOT id/family/turn text. 499/500 Verified rows are materially identical to
princeton-nlp/SWE-bench test-split rows already in corpus-10k.json (`astropy__astropy-7606`
differs: Verified pruned flaky PASS_TO_PASS entries). Consequences:

- Added BEFORE the swe-bench fill: all 500 Verified records are accepted (nothing earlier
  collides), and the swe-bench fill's ~499 twins are silently retired into
  `duplicateCandidatesRemoved["swe-bench"]` while extra swe-bench-train filler keeps the corpus
  at exactly 10k. This is the intended integration.
- Added AFTER the swe-bench fill (wrong): ~499 Verified records would be rejected as duplicates
  and the `accepted !== records` guard above would (correctly) fail the build.

## 2. batch-drive.mjs — provisioning + oracle chain

**No edits required.** The family deliberately reuses the complete existing SWE-bench chain;
every relevant branch already matches `swe-bench-verified`:

- Task detection: `isSWEbenchTask` (swebench-environment.mjs) = `/^swe-bench/i.test(family) &&
  task.swebench !== undefined` — true for every record.
- Provisioning: the existing unconditional `provisionSWEbenchEnvironment(task, workspace,
  { privateDir: resolve(privateTaskDir, "swebench"), containerImage: modelIsolation.image })`
  call (and the `dryRun: true` fixture-plan variant) returns a
  `swebench-task-environment/v1` context for these tasks and `null` for others — unchanged.
- Turn preparation: `augmentSWEbenchTurn` keys on `/^swe-bench/i` + `swebench.baseCommit/repo`;
  it rebuilds the model-visible turn from `sourcePrompt` via `sanitizeSWEProblemStatement`.
- Model isolation policy: the `/^swe-bench/i` branch grants `CORE_MODEL_TOOLS`, no browser
  origins, and `environment.modelSandboxEnvironment`.
- Oracle chain: the existing terminal branch
  `?? evaluateSWEbenchEnvironment(task, environment, { candidateArtifactPath: … })` grades the
  family (returns `undefined` for non-SWE-bench tasks, so chain order is unaffected). The
  catch-side fallback `/^swe-bench/i.test(family)` → `benchmark-private-oracle/v1 pass:false`
  also already covers it.
- Cleanup/retention: `retainOrCleanupSWEbench` operates on the provisioned context, family-blind.

Spec-field mapping consumed by `normalizeSWEbenchMetadata` →
`provisionSWEbenchEnvironment`/`evaluateSWEbenchEnvironment` (exact):

| record field                        | runtime consumer                                            |
|-------------------------------------|-------------------------------------------------------------|
| `family` (`swe-bench-verified`)      | `isSWEbenchTask` prefix regex                               |
| `swebench.instanceId`                | `meta.instanceId` (result identity, artifacts)              |
| `swebench.repo`                      | checkout URL + TestSpec repo key                            |
| `swebench.baseCommit`                | detached checkout + evaluation baseline                     |
| `swebench.environmentSetupCommit`    | dependency-manifest source commit                           |
| `swebench.version`                   | pinned official `MAP_REPO_VERSION_TO_SPECS_PY` TestSpec key |
| `swebench.failToPass` / `passToPass` | fallback test directives + gradeability predicate           |
| `swebench.testPatch`                 | hidden test patch: canonicalized + applied evaluator-side   |
| `timeout` (230000) / `longRunning`   | select-batch `timeoutFor` parity with existing swe-bench    |

## 3. select-batch.mjs — gradeability predicate

**No edits required.** `sweBenchTaskIsGradeable` already treats any `/^swe-bench/iu` family as
gradeable iff `swebench.failToPass.length > 0 || swebench.testPatch` is a non-empty string. The
builder hard-guarantees BOTH for all 500 records (rows missing either are rejected at build
time, never emitted as `runnable:false` filler — Verified has none). So with `requireRunnable`,
every `swe-bench-verified` record is eligible; this is the exact reason the predicate must (and
already does) treat these as gradeable, unlike `swe-bench-train` whose records carry no test
material and are correctly excluded by the same predicate.

`compactSWEbenchMeta`/`toSpec` pass `swebench` + `oracle` through with fingerprint parity — the
family test asserts `materialTaskFingerprint(spec) === materialTaskFingerprint(task)` for all
500 real records under that exact projection.

Public-artifact safety: `public-selected-batch.mjs` `publicSWEbench` already projects only
`instanceId/repo/baseCommit/environmentSetupCommit/version` — `failToPass`, `passToPass`, and
`testPatch` never reach public artifacts; turn text carries only the official problem statement
plus answer-free setup guidance (asserted by the family tests; note the official
`problem_statement` itself may quote failing test names — that is the sanctioned benchmark
input, e.g. `django__django-14349`).

## 4. corpus-sources.lock.json — fragment

Add under `sources` (pointer to the family-owned lock, mirroring how family material stays
family-owned):

```json
"swe-bench-verified": {
  "dataset": "princeton-nlp/SWE-bench_Verified",
  "lock": "swe-bench-verified.lock.json",
  "lockSha256": "<sha256 of pty-harness/source-locks/swe-bench-verified.lock.json at integration time>",
  "records": 500,
  "runtime": "swe-bench-task-runtime/v1"
}
```

The authoritative pin (revision + parquet sha256 + rows API + page size + grading statement)
lives in `pty-harness/source-locks/swe-bench-verified.lock.json`; the builder re-verifies the
parquet sha256 on every build and refuses tampered or uncached material in `--offline` mode.

## Verification receipts (2026-07-13, reproduced)

- `node --check` clean on `swe-bench-verified-corpus.mjs` + `.test.mjs`.
- `node --test swe-bench-verified-corpus.test.mjs`: **8/8 pass, 0 skipped** — includes the
  real pinned-dataset test (500 records, 500 unique ids, 500 unique material fingerprints,
  gradeability + no-harness-leak assertions on every record, plan builder accepts a sample).
- Source-lock integrity: cached test parquet sha256 ==
  `a45b1fe4e2f0c8390b2b2938ac83e92ed5979000856808f3679c07812e9e6dcd` (matches the lock); all 5
  rows-API pages contiguous, 500 unique instance_ids, all 500 carry FAIL_TO_PASS + test_patch.
- `node swe-bench-verified-corpus.mjs --offline`: `500 records, 500 gradeable`, corpus sha256
  `1ee0cd87a0c71de2ef578139e6b5c4cb0297312c8eeed1ab38a3f6a5b22f9fc7`.
- Dry smoke (`django__django-16485`, spec built exactly as select-batch's `toSpec` →
  batch-drive would consume): `isSWEbenchTask` true, `normalizeSWEbenchMetadata` OK
  (repo `django/django`, version `5.0`, 1 FAIL_TO_PASS / 9 PASS_TO_PASS),
  `makeSWEbenchEnvironmentPlan` → `swebench-task-environment/v1`,
  `testDirectiveSource:"test-patch"` (1 directive), `provisionSWEbenchEnvironment(dryRun)` →
  `status:"dry-run"`; harness-added turn text does not contain the hidden test patch.
- **Real end-to-end grading smoke (`django__django-16485`, sandbox image
  `omega-tui-sim-model-sandbox-amd64:b03520f8bfe51d20`)**: real provision →
  `status:"ready"` (official pinned TestSpec, Python 3.11 conda env + `pip install -e .`);
  `evaluateSWEbenchEnvironment` negative control (unmodified checkout) → **`pass:false`**
  (status 1); official gold code patch applied to the checkout → **`pass:true`** (status 0).
  Result: `{"instance":"django__django-16485","provision":"ready","negativeControlPass":false,
  "goldPass":true}`. Grading is the official deterministic hidden-tests checker only; the gold
  patch was read operator-side from the pinned dataset cache and exists nowhere in the corpus
  records. (The workspace must live under `$HOME` — a `/var/folders` temp dir fails conda
  prefix creation under the sandbox's `--user` uid via virtiofs.)

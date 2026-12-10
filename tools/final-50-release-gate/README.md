# Final 50 release gate

Status: normative policy. Operational readiness is tracked in
[`OPERATOR.md`](./OPERATOR.md). No task identities are selected or frozen by
this document, and this document does not authorize benchmark execution.

This gate replaces a large campaign with one auditable release sample: 50 real
tasks, one scored attempt per task, selected from pinned benchmark sources and
graded by benchmark-native or faithful official deterministic graders. Synthetic
smokes, unit tests, and hand-written demonstrations never count toward the 50.

**Current operational status: NO-GO.** This slice runs no real benchmark task.
The only real benchmark execution contemplated by this policy is the final
release check: exactly these 50 frozen tasks, once each. Contract, unit,
simulation, and selector-only runs are not release attempts or release evidence.

Normative terms such as MUST and MUST NOT are requirements of the gate.

## Fixed portfolio

The future freeze MUST contain exactly five tasks from each row. If a row cannot
supply five eligible tasks, the freeze fails; its quota MUST NOT be moved to an
easier source.

| Source key | Tasks | Job type | Eligible pool and diversity rule | Required grader mapping |
| --- | ---: | --- | --- | --- |
| `terminal-bench-2.1` | 5 | Terminal and systems work | Terminal-Bench 2.1 tasks with pinned task material and official verifier; at least four distinct source category/tag signatures | `evaluateTerminalBenchTask`; official `tests/test.sh`, with pass iff the isolated official reward is `1` |
| `swe-bench-verified` | 5 | Repository issue repair | Runnable SWE-bench Verified test tasks from five distinct repositories | `evaluateSWEbenchEnvironment`; official SWE-bench TestSpec and hidden tests |
| `bfcl` | 5 | Function and API calling | Runnable BFCL v4 AST tasks spanning at least four official categories, including a multiple or parallel category | `evaluateBfclTask`; official BFCL decoder and `ast_checker` |
| `tau2` | 5 | Stateful customer support | Pinned Tau2 telecom base tasks with five distinct evaluation-action signatures | `evaluateTau2Task`; native `EnvironmentEvaluator` and `ActionEvaluator`, with reward exactly `1` |
| `webarena` | 5 | Stateful browser operation | Only tasks accepted by `webArenaOfficialEvaluatorSupport`; at least three sites and no more than two tasks from one site | `evaluateWebArenaOfficialTask`; supported official string, program/state, or verified response evaluator |
| `gaia` | 5 | Research with web and files | Runnable GAIA validation tasks representing levels 1, 2, and 3, with at least two file-backed tasks | `evaluateGaiaAnswer`; line-faithful port of the official GAIA `question_scorer` |
| `coding-bench` | 5 | Code generation from a specification | Two HumanEval+, one MBPP+, and two BigCodeBench tasks, all with pinned official tests | `evaluateCodingBenchTask`; the corresponding EvalPlus or BigCodeBench official deterministic tests |
| `spider2` | 5 | Data analysis and SQL | Runnable Spider 2 local-SQLite tasks using five distinct databases | `evaluateSpider2Answer`; official execution-match against the gold result set |
| `assistantbench` | 5 | Open-web assistant research | Five unique validation tasks spanning at least two source difficulty labels | `evaluateAssistantBenchAnswer`; official `question_scorer` deterministic answer match |
| `toolathlon` | 5 | Multi-tool productivity | Runnable `local-pure` tasks with five distinct task names and at least three tool-set signatures | `evaluateToolathlonTask`; official per-task `evaluation/main.py` state checker |

Reusable source locks, corpus loaders, and evaluators live in
`bench/harnesses/tui-real-simulation/pty-harness/`. Dedicated freeze adapters
live in `tools/final-50-sources/`. Their exact bytes are inputs to the future
freeze, not mutable copies to maintain here.

The following sources are not eligible for this gate today:

- BrowseComp and WebVoyager use deliberate deterministic substitutes for their
  official model judges.
- AppWorld, MCP-Atlas, MLE-bench, JobBench, OSWorld-Verified, and ZClawBench are
  currently marked un-runnable or lack a complete released runtime/grader path.
- The local `seed-batch.json`, probes, synthetic tasks, and benchmark training
  splits are not release evidence.

A source can become eligible only in a new policy version committed before any
selection or attempt. It cannot be swapped into an already frozen campaign.

Every task requires a pinned, source-derived `jobVariantSignature` that
identifies its semantic work variant without using task ids, material hashes,
prompts, references, or grader data. It must be distinct for all five tasks in a
source. The additional diversity metadata keys are normative so an independent
validator does not have to infer adapter-specific labels:

| Source key | Required `diversityKeys` |
| --- | --- |
| `terminal-bench-2.1` | `jobVariantSignature`, `categoryTagSignature` |
| `swe-bench-verified` | `jobVariantSignature`, `repository` |
| `bfcl` | `jobVariantSignature`, `category` |
| `tau2` | `jobVariantSignature`, `evaluationActionSignature` |
| `webarena` | `jobVariantSignature`, `site` |
| `gaia` | `jobVariantSignature`, `level` (1, 2, or 3), and `fileBacked` (boolean) |
| `coding-bench` | `jobVariantSignature`, `dataset` (`humaneval+`, `mbpp+`, or `bigcodebench`) |
| `spider2` | `jobVariantSignature`, `database` |
| `assistantbench` | `jobVariantSignature`, `difficulty` |
| `toolathlon` | `jobVariantSignature`, `taskName`, and `toolSetSignature` |

Values come from pinned source metadata. Each source record MUST contain exactly
the keys shown in the table: missing keys, extra nonce or salt keys, manually
normalized aliases, or operator-authored replacements make the task ineligible.

## Candidate eligibility

A task enters the candidate manifest only when all of these checks pass without
calling a model:

1. The source revision, source files, task material, runtime image, and grader
   implementation are content-addressed. The canonical per-source lock lists
   the complete sorted set of eligible task-material digests, not a
   post-selection subset.
2. The current adapter marks the task runnable, and its readiness predicate
   confirms that every required environment and private grader dependency is
   available.
3. The grader is the mapping in the fixed portfolio. A fallback, heuristic,
   manual review, or newly introduced judge is not allowed.
4. The task is absent from annotation quarantine and has no contested or
   placeholder reference value.
5. Its material fingerprint is unique across the complete candidate pool.
6. It has not been attempted by the release candidate, used for prompt or policy
   tuning, or included in a durable development campaign. Any prior attempt
   excludes the task regardless of whether that attempt passed.
7. Model-visible input contains no reference answer, verifier secret, hidden
   test, expected database state, or grader output.
8. The task can run in a fresh task-scoped tenant, workspace, browser profile,
   memory namespace, and sandbox without state inherited from another task.
9. Its secret-free `jobSignature` can be recomputed from the pinned semantic
   source metadata defined below. A task with missing, malformed, or
   non-recomputable signature metadata is ineligible.

Missing metadata is an eligibility failure. An operator MUST NOT infer or repair
metadata manually during selection.

## Portfolio-wide job signatures

Each candidate and frozen task has one required, lowercase SHA-256
`jobSignature`. It is a deterministic semantic signature, not a label supplied
by an adapter, model, or operator. The selector computes it as:

```text
SHA256(
  "omega-final-50/semantic-job-signature/v1\n" +
  canonical-json({
    jobVariantSignature: diversityKeys.jobVariantSignature
  })
)
```

`canonical-json` recursively sorts object keys, preserves array order, uses
UTF-8 JSON without insignificant whitespace, and uses the primitive JSON
representations. `diversityKeys.jobVariantSignature` is a normalized,
source-independent semantic identifier for the work variant. It MUST mean the
same thing across benchmark adapters; source name, revision, lock digest, task
id, and operator-authored salts are deliberately excluded so that the same job
cannot evade duplicate detection by appearing in another source. It is pinned,
source-derived metadata from the candidate manifest and MUST be secret-free.
Prompts, reference answers, hidden tests, verifier secrets, grader outputs,
credentials, cookies, runtime logs, and operator annotations MUST NOT be
inputs.

The signature must be recomputed from the frozen record by an independent
verifier. All 50 job signatures are unique across the complete frozen
portfolio, not merely within a source. The signature is additional to
`sourceTaskId` and `taskMaterialSha256`: those fields prevent duplicate task
identity or bytes, while the signature makes the selected job's pinned semantic
metadata auditable. Task identity, material hashes, candidate rank, surface,
and evaluator identity MUST NOT be signature inputs.

A duplicate, missing, malformed, or non-recomputable job signature is a
freeze-validation failure. During deterministic selection, a candidate whose
signature is already accepted is skipped; if that prevents any source from
filling its exact quota of five, the freeze fails. No operator may rename,
salt, override, or manually repair a signature. A signed manifest containing a
duplicate or invalid signature is structurally invalid and cannot authorize an
attempt. If a signature mismatch is discovered after freeze, the campaign has
an integrity violation and cannot authorize release; it may only be replaced by
a newly frozen, unrun campaign.

## Deterministic selection and freeze

Selection is a no-model operation and occurs once for a release candidate:

1. Release security assigns one stable `campaignId` in one initialized,
   append-only registry namespace. The registry directory, signing key, and
   trusted public-key fingerprint are bound when that registry handle is
   created and cannot be replaced per operation. A signed root-identity record
   binds the real path, device, inode, random nonce, and registry key; an exact
   parent-side anchor survives directory replacement and is checked before and
   during publication and issuance. Symlink roots or state files are forbidden.
   Ordinary same-UID files do not resist deletion of both copies or filesystem
   rollback. Production issuance MUST therefore run behind an authenticated
   signer and persist the one-shot claim in independently administered
   append-only or WORM storage that the benchmark runner cannot unlink.
   The SHA-256 of the exact signed root-identity bytes is
   `registryRootIdentitySha256`; it is a release root distinct from the registry
   public-key fingerprint.
   The campaign id is the
   registry uniqueness key: a second precommit publication or entropy issuance
   for that campaign MUST fail even when a caller supplies different
   precommitment bytes or a different release candidate. The registry MUST NOT
   assign a replacement id for the same release candidate after selection is
   abandoned; an abort consumes the id and the gate is non-passing.
2. Commit the immutable release candidate before generating source evidence.
   The commit includes this policy, the trusted launcher, selector, semantic
   validator, source adapters and extractors, model configuration, composition
   definition, tool inventory, and build inputs. Release security independently
   resolves the commit-to-tree relationship and the exact launcher, policy,
   build artifact, model configuration, composition, and tool-inventory bytes
   from the trusted Git object store with replacement objects disabled. It also
   fixes the exact target-host Node executable digest. These values become
   authoritative only when the separately pinned release authority signs them
   together in step 8; matching internally cross-referenced values is
   insufficient. A working tree, process environment, or operator-supplied
   repository path is not a trust root.
3. Generate complete source evidence against that immutable release commit and
   tree. Each source adapter MUST bind its own executable bytes and evidence
   authorities to the trusted tree before deriving readiness, quarantine,
   prior-attempt, and eligibility records. Only after those checks may release
   security independently resolve the source-lock-set digest for inclusion in
   the signed release authorization. Source evidence or a source lock created
   before the release tree is fixed is invalid.
4. For every eligible task, build a canonical task-material manifest using
   protocol `omega-final-50-task-material/v1`. It contains `taskId`,
   `sourceTaskId`, `source`, `sourceRevision`, `jobType`, `promptSha256`,
   `diversityKeys`, `evaluator`, `benchmarkTimeoutMs`, and `payloadSha256`.
   Hash the exact canonical manifest bytes as `taskMaterialSha256`; retain the
   independently supplied prompt and source task-payload bytes whose hashes it
   declares.
5. Build one canonical per-source artifact using protocol
   `omega-final-50-source-lock/v1`. It contains `source`, `sourceRevision`,
   `officialSnapshotSha256`, `eligibilityExtractorSha256`,
   `readinessSnapshotSha256`, `quarantineLedgerSha256`,
   `priorAttemptLedgerSha256`, and the sorted, unique
   `eligibleTaskMaterialSha256` array for the complete eligible pool. Benchmark
   curation or release security generates this from the pinned official
   snapshot and deterministic extractor, then supplies the canonical
   `omega-final-50-source-lock-set/v1` digest to release security for the signed
   authorization. The operator cannot choose or replace that authorized
   digest. A candidate addition or removal relative to a source lock is a
   freeze failure.
6. Build a canonical candidate manifest from the locked eligible tasks using
   protocol `omega-final-50-candidate-manifest/v1`. Its `candidates` records
   contain `taskId`, `sourceTaskId`, `source`, `jobType`, `sourceRevision`,
   `sourceLockSha256`, `taskMaterialSha256`, `promptSha256`, `diversityKeys`,
   `evaluator`, and `benchmarkTimeoutMs`. Sort object keys, sort records by
   `(source, sourceTaskId, taskMaterialSha256)`, encode as UTF-8 JSON without
   insignificant whitespace, and record its SHA-256.
7. Resolve the canonical selector dependency bundle from the trusted release
   tree. It uses protocol
   `omega-final-50-selector-dependency-bundle/v1` and contains exactly these two
   sorted file records:

   - `tools/final-50-selector.mjs`
   - `tools/final-50-release-gate/final50-validator.mjs`

   Each record contains exactly `path`, `sha256`, and `bytesBase64`.
   `selectorSha256` is the SHA-256 of the exact canonical bundle bytes, not the
   digest of the selector file alone. The selector MUST run through the trusted
   launch path. The JavaScript bootstrap extracts the exact selector and
   validator blobs from the trusted commit/tree into a private temporary
   checkout, verifies the canonical bundle digest, and starts a child with a
   scrubbed environment. A native OS supervisor MUST first verify a complete
   packaged Node runtime closure, reject loader, preload, inspector, and
   runtime-option injection before JavaScript starts, and sign an execution
   receipt binding the exact child invocation and stdout artifact. Hashing only
   `process.execPath`, checking `process.execArgv` after startup, or hashing
   working-tree bytes before starting an untrusted Node process is not
   sufficient. The selector digest in the signed release authorization MUST
   match the bundle reconstructed from the commit and tree bound by that same
   authorization.

   The current v1 authorization and freeze schema do not yet carry the runtime
   closure, native-supervisor identity, receipt-key fingerprint, or signed
   execution receipt. Therefore a v1 freeze remains NO-GO for execution even
   when all current contract tests pass; these bindings require a versioned
   protocol update before the gate can authorize attempt one.

   Direct JavaScript selector APIs are explicitly **unattested**. Their output
   is for library tests and local inspection only; it cannot publish a
   precommitment, obtain registry entropy, mint a frozen task, or authorize an
   attempt. Only a native-supervisor-signed execution receipt for the trusted
   selector invocation can make selector output eligible for the release chain.
8. Release security signs one canonical release authorization using protocol
   `omega-final-50-release-authorization/v1`. Its statement contains exactly
   `campaignId`, `launcherSha256`, `nodeSha256`, `releaseGitCommit`,
   `releaseGitTree`, `selectorSha256`, `sourceLockSetSha256`,
   `registryPublicKeyFingerprintSha256`, `registryRootIdentitySha256`,
   `policySha256`,
   `buildArtifactSha256`, `modelConfigSha256`, `compositionSha256`,
   `toolInventorySha256`, `authorityKeyFingerprintSha256`, and
   `authorizedAt`. The Ed25519 signature covers canonical
   `{protocol, statement}` bytes. The authority's canonical DER SPKI
   fingerprint is pinned outside the release package. Every formerly loose
   release root comes only from this signed statement; matching command-line
   assertions are not trust.
9. Run selector phase one and compute the immutable precommitment:

   ```text
   SHA256(
     "omega-final-50/precommitment/v1\n" +
     canonical-json({
       campaignId,
       launcherSha256,
       nodeSha256,
       releaseGitCommit,
       releaseGitTree,
       buildArtifactSha256,
       agentCompositionFingerprint,
       parityProfile,
       model,
       policySha256,
       selectorSha256,
       sourceLockSetSha256,
       candidateManifestSha256,
       registryPublicKeyFingerprintSha256,
       registryRootIdentitySha256,
       releaseAuthorizationSha256,
       releaseAuthorizationAuthorityFingerprintSha256,
       thresholds
     })
   )
   ```

   Phase one emits canonical protocol
   `omega-final-50-selector-precommitment/v1`, including the exact release
   input, selector dependency closure, trusted source-lock-set digest,
   candidate-manifest digest, precommitment, entropy trust boundary, registry
   key and root-identity fingerprints, exact release-authorization digest, and
   externally pinned release-authority fingerprint. No entropy may exist yet.
10. Publish the exact precommitment artifact through the append-only registry.
   The registry atomically persists and signs canonical protocol
   `omega-final-50-precommit-publication-receipt/v1`. Its statement contains
   exactly `campaignId`, `precommitmentSha256`,
   `precommitmentArtifactSha256`, `publishedAt`, `publisher`, and
   `registryKeyFingerprintSha256` plus `registryRootIdentitySha256`; its
   Ed25519 signature covers canonical
   `{protocol, statement}` bytes. A second publication for the same campaign
   MUST fail regardless of whether its precommitment differs. `publishedAt` is
   generated by the registry, never supplied by the caller. Before the root
   state is written, the registry exclusively creates an independent
   parent-side campaign claim keyed by root identity, operation, and campaign.
   Losing either state copy therefore fails closed rather than enabling a retry.
   The file-backed implementation is not the production durability authority:
   deleting both copies is a registry compromise and MUST be prevented by the
   separately administered append-only deployment.
11. After the signed publication receipt exists, the same initialized registry
    generates one fresh, unpredictable 256-bit value with its cryptographic
    random-number generator. No caller may supply, preview, retry, or replace
    the entropy. The registry constructs the canonical entropy artifact using
    protocol
    `omega-final-50-selection-entropy/v2`. It contains exactly `protocol`,
    `campaignId`, `precommitmentSha256`, `entropyHex`,
    `precommitPublicationReceiptSha256`, `issuanceSequence`, `issuedAt`, and
    `issuer`. `issuanceSequence` MUST be `1`, and the receipt digest MUST bind
    the exact signed publication receipt.
12. In the same one-shot issuance operation, the registry verifies the stored
    publication, atomically persists the generated entropy artifact, and signs
    canonical protocol
    `omega-final-50-selection-issuance-receipt/v1`. Its statement contains
    exactly `campaignId`, `precommitmentSha256`,
    `precommitPublicationReceiptSha256`, `selectionEntropySha256`,
    `issuanceSequence`, `consumedAt`, and
    `registryKeyFingerprintSha256` plus `registryRootIdentitySha256`; its
    Ed25519 signature covers canonical
    `{protocol, statement}` bytes. A second issuance for the same campaign MUST
    fail regardless of its precommitment. The operation returns both the exact
    entropy artifact bytes and exact signed issuance-receipt bytes only after
    exclusive persistence succeeds. The signed issuance receipt, not a bare
    entropy digest, establishes that the trusted registry generated and
    consumed exactly one draw.
    The registry generates both `issuedAt` and `consumedAt` and fails closed if
    its clock moves backward relative to the signed publication or issuance.
    `publishedAt <= issuedAt <= consumedAt <= frozenAt` MUST hold.
13. Derive the seed without operator input:

   ```text
   SHA256(
     "omega-final-50/v1\n" +
     precommitment_sha256 + "\n" +
     entropy_hex
   )
   ```

   Changing the release commit/tree, build, model, composition, parity profile,
   tools, thresholds, policy, selector, source locks, or candidate pool after
   entropy issuance breaks the precommitment. Changing the campaign id,
   publication receipt, entropy bytes, issuance receipt, registry key, or
   registry root identity breaks the signed registry chain. None can be varied
   to reroll task ranks or tune the runtime after seeing selected tasks.
14. Process sources in the exact fixed-portfolio table order. Within each
   source stratum, rank every candidate by:

   ```text
   SHA256("omega-final-50/rank/v1\n" + derived_seed + "\n" + task_material_sha256)
   ```

   Break a digest tie by the UTF-8 source task id. Walk the ranking in order,
   skip only a candidate whose recomputed `jobSignature` was already accepted
   by an earlier source, and take the first five remaining candidates. The five
   MUST satisfy that source's diversity rule; otherwise the freeze fails. The
   selector MUST NOT skip a ranked candidate merely to make the diversity rule
   pass. If five cannot be accepted for any row, fail the freeze.
15. Assign surfaces after task selection. Sort each source's five accepted
   tasks by the same rank and map them to its precommitted surface multiset:

   | Sources | TUI | Web chat | Managed agent |
   | --- | ---: | ---: | ---: |
   | Terminal-Bench, SWE-bench Verified, BFCL | 1 | 2 | 2 |
   | Tau2, WebArena, GAIA | 2 | 1 | 2 |
   | Coding-bench, Spider 2, AssistantBench, Toolathlon | 2 | 2 | 1 |
   | **Total** | **17** | **17** | **16** |

   The precommitted surface vectors, in table-column order, are:

   - Terminal-Bench, SWE-bench Verified, BFCL:
     `["tui", "web-chat", "web-chat", "managed-agent", "managed-agent"]`
   - Tau2, WebArena, GAIA:
     `["tui", "tui", "web-chat", "managed-agent", "managed-agent"]`
   - Coding-bench, Spider 2, AssistantBench, Toolathlon:
     `["tui", "tui", "web-chat", "web-chat", "managed-agent"]`

   Rotate the applicable vector to the left by:

   ```text
   uint32be(
     first four bytes of SHA256(
       "omega-final-50/surface-rotation/v1\n" +
       derived_seed + "\n" +
       source_key
     )
   ) mod 5
   ```

   Assign the rotated vector to tasks sorted by `(candidateRankSha256,
   sourceTaskId)`. This prevents manual task-to-surface placement.
16. Write one freeze manifest conforming to
   [`freeze-manifest.schema.json`](./freeze-manifest.schema.json). It MUST carry
   all 50 task identities, material hashes, and recomputable job signatures,
   source and grader identities, surface assignments, release/model/composition
   fingerprints, unbounded limit declarations, and precommitted release
   thresholds. Its `selection` object MUST bind
   `precommitPublicationReceiptSha256`, `selectionEntropySha256`,
   `selectionIssuanceReceiptSha256`, and
   `registryPublicKeyFingerprintSha256` plus
   `registryRootIdentitySha256`. The `tasks` array order is fixed:
   fixed-portfolio source order, then rank order within each source; ordinals
   are exactly one through 50.
17. Build a canonical reviewer authorization artifact with protocol
   `omega-final-50-reviewer-authorization/v1`. It maps each authorized reviewer
   identity and key id to an Ed25519 public-key fingerprint. Record its SHA-256
   in `selection.reviewerAuthorizationSha256`. Before reviewing the candidate,
   release security publishes that digest through verifier configuration or
   another trusted channel outside the release package. The validator MUST be
   given that externally pinned digest and reject a manifest or authorization
   artifact that does not match it. Supplying the authorization artifact beside
   the manifest is not a trust root.
18. Build the approval payload by omitting both the top-level `approvals` field
   and `selection.approvalPayloadSha256`, then canonicalize it and record its
   SHA-256. This two-field omission is normative and avoids a self-referential
   digest. Each reviewer signs the UTF-8 bytes formed from:

   ```text
   "omega-final-50/approval/v1\n" +
   canonical-json({
     reviewer,
     reviewerKeyId,
     publicKeySha256,
     signedAt,
     approvalPayloadSha256
   })
   ```

   Obtain at least two Ed25519 approvals from distinct reviewer identities and
   distinct public-key fingerprints, set `selection.approvalPayloadSha256`, and
   append the approvals. The first structurally and semantically valid signed
   manifest is authoritative. Re-running selection MUST produce identical
   selection bytes.

The canonical source-lock-set artifact uses protocol
`omega-final-50-source-lock-set/v1` and contains exactly one
`{source, sourceRevision, sourceLockSha256}` entry for every fixed source.
Each referenced per-source lock uses protocol
`omega-final-50-source-lock/v1` and contains that source identity plus the
official source snapshot, deterministic eligibility extractor, readiness
snapshot, quarantine ledger, prior-attempt ledger, and sorted unique SHA-256
list of every eligible canonical task-material manifest.

Digest consistency alone is not source eligibility. Each dedicated adapter must
parse its authoritative evidence protocols, recompute the complete eligible
pool, and derive `jobVariantSignature` from pinned source semantics before
release security signs the source-lock set. Empty or opaque evidence bytes, or
caller-authored semantic labels, cannot satisfy that adapter proof. The generic
validator binds exact bytes and cross-artifact membership; it does not replace
the ten source-specific semantic verifiers.

The manifest is not frozen merely because it conforms to JSON Schema. Before an
attempt, [`final50-validator.mjs`](./final50-validator.mjs) MUST validate the
manifest together with all of these independently supplied exact bytes:

- `policyBytes`; `selectorBytes`, containing the canonical selector dependency
  bundle; `candidateManifestBytes`; `sourceLockSetBytes`; and every entry in
  `sourceLockBytes`;
- `precommitmentArtifactBytes`, `precommitPublicationReceiptBytes`,
  `selectionEntropyBytes`, `selectionIssuanceReceiptBytes`,
  `registryPublicKeySpkiBytes`, `releaseAuthorizationBytes`,
  `releaseAuthorizationAuthoritySpkiBytes`, and
  `reviewerAuthorizationBytes`;
- every official source snapshot, eligibility extractor, readiness snapshot,
  quarantine ledger, and prior-attempt ledger bound by the source locks;
- release build-artifact manifest, model configuration, canonical composition
  definition, and canonical tool inventory, each supplied as exact bytes and
  checked against its corresponding digest in the verified signed release
  authorization; and
- every task-material manifest, model-visible prompt, source task payload, and
  evaluator implementation named by the candidate pool.

The verifier receives
`trustedReleaseAuthorizationAuthorityFingerprintSha256` and
`trustedReviewerAuthorizationSha256` from configuration or another channel
outside the release package. It verifies the exact signed release
authorization against the first root, then obtains the campaign, launcher,
Node, release Git, selector, source-lock-set, registry-key, policy, build,
model, composition, tool, and registry-root-identity roots exclusively from
that signed statement.
The registry value is the SHA-256 fingerprint of the exact canonical DER SPKI
Ed25519 public-key bytes. Neither `selectionEntropySha256` nor any unsigned
digest supplied beside the release package is an external trust root.

The validator decodes canonical JSON with fatal UTF-8 handling, proves that the
candidate pool is exactly the union authorized by the source locks, binds every
candidate field to canonical task material plus exact prompt and payload bytes,
verifies the release-authorization signature and all of its byte bindings,
recomputes the selector bundle and precommitment, verifies both registry
signatures and their one-shot byte bindings against the authorized registry
key, recomputes the first-five selection and surface assignment, binds every
frozen field to a selected candidate, verifies the externally rooted reviewer
mapping and signatures, and recomputes all digests. Missing bytes,
non-canonical JSON, digest mismatch, invalid release, registry, or reviewer
authority, or any structural or semantic error prevents freeze.

No task prompt or identity may be hidden from reviewers after freeze, but private
grader material remains inaccessible to the agent.

## No cherry-picking

After the freeze-manifest hash is approved:

- No task may be added, removed, reordered, replaced, or moved to another
  surface.
- No `jobSignature` or metadata used to recompute it may be renamed, salted,
  overridden, or manually repaired. A duplicate or failed recomputation is an
  integrity violation, not a replacement opportunity.
- No source lock, adapter, grader, model, system prompt, tool contract, policy,
  memory mode, sandbox image, or agent composition may change.
- There is one scored attempt per task. A model retry performed by normal product
  retry logic remains part of that same attempt and must be evidenced.
- A timeout, refusal, policy block, provider failure, environment failure,
  malformed answer, grader failure, missing receipt, or operator cancellation is
  a non-pass in the primary denominator.
- A newly discovered bad benchmark item may be annotated in the report, but it
  remains a non-pass in the headline `passes / 50`. It is never replaced.
- Any required product or harness change invalidates the entire freeze. A new
  policy/version and new release candidate may be frozen only before running a
  replacement campaign; results from versions MUST NOT be combined.

Operators may abort for security or cost containment, but an abort cannot erase
attempted or unattempted denominator entries.

## Terminal-Bench execution boundary

The Terminal-Bench 2.1 runtime adapter is a constrained execution component,
not a generic Docker wrapper. Complete signed freeze validation can decode only
a process-local candidate task whose task material, exact task payload,
model-visible prompt, evaluator implementation, runtime image, and source
revision match the freeze. Parsing a payload, supplying matching caller hashes,
or passing that validation does not mint release execution authority.

For a validated candidate task:

- caller-injected Docker runners, Docker binaries, images, task contexts, or
  evaluator substitutions are forbidden;
- provisioning requires a fresh, task-owned workspace and exact prompt,
  evaluator, runtime, task-material, and payload binding;
- the official verifier must use the bound runtime and evaluator, and both a
  successful post-run container inspection and an official reward of `1` are
  required for a pass; and
- stale workspaces, missing or ambiguous container cleanup, a mutated binding,
  a nonzero verifier exit, an OOM/error state, or a missing reward are
  non-passes.

The current adapter deliberately refuses Final-50 execution before starting an
agent. A native supervisor must first provide a signed execution receipt that
binds the immutable runtime closure, release authorization, exact selected task,
and process result. Process-local validation is test infrastructure only and
cannot be promoted into that receipt.

An enforceable per-workspace storage quota is not implemented by the current
portable Docker path. This remains a hard execution NO-GO until the managed
runtime can enforce and attest the benchmark's storage limit. Recording a quota
without enforcing it is not sufficient.

## Execution limits

Omega MUST apply no token, cost, turn, provider-operation, terminal-operation,
or continuation cap. The future manifest encodes these fields as JSON `null`.
Provider context-window constraints and benchmark-native wall-clock, CPU, memory,
storage, and network rules still apply and must be recorded. They are not
silently raised or lowered by a surface.

All 50 tasks use one frozen model and provider route. Automatic fallback to a
different model is forbidden. Usage and cost are observed metrics, never stop
conditions.

The release candidate is immutable during the campaign. Task-local memory and
multi-turn state are allowed, but every task starts from a fresh namespace.
Cross-task memory promotion, online prompt mutation, RSI changes, and learned
tool or policy updates are held until all 50 attempts and grades are sealed.

## Cross-surface harness parity

TUI, web chat, and managed-agent attempts MUST enter the same canonical agent
controller and the fixed `alpha-parity-v1` profile. The freeze records
`omega-alpha-parity-receipt/v4`, approval mode `frozen-policy`, durability
backend `task-scoped`, and `rsiEnabled: false`; alternate self-declared values
are invalid. Each attempt must emit:

- the canonical controller receipt;
- the shared composition fingerprint;
- a surface reference containing prompt hash, tool-inventory hash, sandbox id,
  approval mode, durability backend, and RSI declaration;
- the model/provider/config fingerprint; and
- a task-attempt id bound to the frozen task material and surface assignment.

Allowed surface differences are presentation, transport, login/takeover UX, and
the concrete sandbox or browser lease required to expose the same declared tool
contract. Hidden benchmark-only decomposition, proof search, verifier access,
extra tools, altered prompts, or different retry semantics are forbidden.

A composition mismatch does not become a fourth result class: the attempt is a
non-pass and the campaign fails the parity/integrity gate.

## Evidence and scoring

The host-private evidence root is authoritative. The model workspace MUST NOT be
able to read or write grader inputs, grader outputs, campaign summaries, or
signed receipts.

Each attempt requires, at minimum:

- signed freeze-manifest hash, approval-payload hash, release Git tree,
  task/source/material fingerprints, recomputed job signature, and source-lock
  hash;
- surface assignment, canonical composition reference, model/provider identity,
  environment/image identity, and task-attempt id;
- timestamps, terminal status, complete tool/action timeline, final response,
  produced artifacts, and observed token/cost usage;
- private grader input/output hashes, grader implementation hash, raw benchmark
  reward or metric, and normalized binary pass;
- hashes for stdout, stderr, screenshots or browser evidence when applicable,
  and cleanup/lease evidence; and
- one campaign root hash covering all 50 attempt records and the freeze
  manifest.

Public evidence is a redacted projection. It may expose task identity, source,
surface, status, observed usage, pass/fail, and hashes, but never hidden tests,
gold answers, credentials, cookies, or private grader material.

The primary score is:

```text
headline_pass_rate = official_binary_passes / 50
```

The denominator is always 50. Missing or invalid evidence counts as non-pass.
Raw benchmark rewards are reported separately and are never averaged across
incompatible benchmarks. The report also shows `passes / 5` for every source and
`passes / assigned tasks` for every surface.

Release thresholds MUST be numeric and signed in the freeze manifest before the
first attempt. They may be stricter, but MUST NOT be lower than 40 headline
passes, 3 passes for every source, and a 0.75 pass rate for every surface. A
campaign authorizes release only when:

1. all 50 denominator entries and their evidence records are sealed;
2. the precommitted headline, per-source, and per-surface thresholds pass;
3. there are zero grader-isolation, evidence-integrity, secret-leakage, or
   composition-parity violations; and
4. an independent verifier recomputes every digest and score from the private
   evidence root.

## Pre-freeze checklist

The eventual freeze review must confirm:

- [ ] No benchmark task has been executed as part of selection.
- [ ] Exactly ten source strata exist and each quota is five.
- [ ] Candidate, source-lock, selector, policy, release, and model digests are
      immutable.
- [ ] Every grader mapping matches the fixed portfolio and passes a
      side-effect-free readiness check.
- [ ] All selected task and material fingerprints are unique.
- [ ] All 50 recomputed, secret-free job signatures are unique across the
      complete portfolio.
- [ ] Surface totals are TUI 17, web chat 17, and managed agent 16.
- [ ] Every artificial token, cost, turn, and operation cap is `null`.
- [ ] Thresholds and two reviewer approvals are present before attempt one.
- [ ] The semantic validator passes with the pinned policy, selector, candidate,
      source-lock-set, reviewer authorization, build, model, composition, tool
      inventory, and evaluator bytes supplied independently.
- [ ] The agent cannot access private grader or campaign evidence paths.
- [ ] No selected task has prior-attempt or tuning lineage.

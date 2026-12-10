# Final 50 operator runbook

## Current status

**NO-GO: the tooling foundation is implemented, but the Final-50 gate is not
executable.**

The policy, schema, semantic validator, canonical artifact builder, two-phase
selector, freeze assembler, approval verifier, and Terminal-Bench 2.1 source
adapter have deterministic contract tests. No task identity has been selected
or frozen, and no benchmark execution is authorized. This slice runs no real
benchmark tasks. The final release check, once the gate is GO, is exactly 50
real frozen tasks; no other benchmark run contributes release evidence.

The gate remains NO-GO until:

- all ten source adapters can derive complete eligible pools from immutable
  source evidence;
- release security publishes every external trust root;
- the signed one-shot selection registry is initialized behind an authenticated
  signer with an independently administered append-only or WORM claim store;
- a native OS supervisor verifies a complete packaged Node runtime closure and
  signs an execution receipt binding exact selector stdout;
- TUI, web chat, and managed-agent launch adapters produce the same controller
  receipt and composition fingerprint;
- private grading, evidence sealing, and report verification are wired;
- every managed benchmark runner executes a private captured material snapshot
  rather than reopening mutable corpus paths; and
- Final-50 Terminal-Bench execution is minted from complete signed freeze
  validation, without caller-injected Docker runners, and enforces all bound
  prompt, evaluator, runtime, payload, and workspace identities;
- the managed runtime enforces and attests each benchmark workspace storage
  quota; and
- the complete freeze validates before attempt one.

`pnpm check:final50` tests contracts only. A green result is not release
evidence and does not authorize any benchmark task.

## Implemented foundation

| Component | Path | Status |
| --- | --- | --- |
| Normative policy | [`README.md`](./README.md) | Implemented |
| Freeze schema | [`freeze-manifest.schema.json`](./freeze-manifest.schema.json) | Implemented |
| Semantic validator | [`final50-validator.mjs`](./final50-validator.mjs) | Implemented and adversarially tested |
| Canonical artifact builder | [`../final-50-artifacts.mjs`](../final-50-artifacts.mjs) | Library API |
| Two-phase selector | [`../final-50-selector.mjs`](../final-50-selector.mjs) | CLI and library API |
| Signed one-shot registry | [`../final-50-registry.mjs`](../final-50-registry.mjs) | Library API; secured signer deployment still required |
| Selector bootstrap verifier | [`../final-50-trusted-launcher.cjs`](../final-50-trusted-launcher.cjs) | Contract foundation only; native supervisor, full Node runtime closure, and signed execution receipt missing |
| Freeze assembly | [`../final-50-freeze.mjs`](../final-50-freeze.mjs) | Library API |
| Terminal-Bench 2.1 adapter | [`../final-50-sources/terminal-bench-2-1.mjs`](../final-50-sources/terminal-bench-2-1.mjs) | Hardened runtime boundary and contract tests; authoritative evidence, managed snapshot execution, and enforceable storage quota still required |
| Remaining source adapters | `tools/final-50-sources/` | Missing |
| TUI/web/managed parity launch adapters | Not yet implemented | Missing |
| Private attempt/evidence sealer | Not yet implemented | Missing |
| Final report verifier | Not yet implemented | Missing |

The reusable benchmark loaders and evaluators remain under
`bench/harnesses/tui-real-simulation/pty-harness/`. They are inputs to dedicated
Final-50 adapters; they are not themselves freeze-grade source evidence.

## Foundation check

Run only the deterministic contract suite:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check:final50
```

The build is a precondition, not a formality: the release-gate tests read the
built CLI launcher at `packages/cli/dist/index.js` to construct their fixtures.
From an unbuilt checkout the suite fails with
`test-fixture repository CLI launcher is missing at <path>`.

This command must not start a model, browser task, container, grader, or
benchmark attempt.

The Terminal-Bench adapter tests always generate a repository-contained
89-task corpus for deterministic contract coverage. When
`../terminal-bench-2-1` is present, the same command also parses all 89
extracted official task layouts and verifies the known
`install-windows-3.11` production-lock mismatch. CI checkouts without that
external corpus skip those two additional checks. Neither path is authoritative
source evidence or release authorization.

Direct JavaScript selector APIs return explicitly unattested output. They are
for deterministic tests and inspection, not release selection. They cannot
publish a precommitment, request entropy, mint a frozen task, or authorize an
attempt. A native supervisor must sign the trusted selector invocation and its
stdout receipt before selector output can enter the release chain.

## External trust roots

The operator-controlled release package is not a trust root. Release security
must issue or independently resolve all of the following:

| Trust root | Requirement |
| --- | --- |
| Release-authorization authority fingerprint | SHA-256 of the exact canonical DER SPKI Ed25519 key, pinned outside the release package |
| Signed release authorization | One canonical artifact binding campaign, launcher, Node, Git, selector, source-lock, registry key and root identity, policy, build, model, composition, and tool roots |
| Registry namespace | One append-only directory and Ed25519 identity initialized once; its signed key fingerprint and exact root-identity digest must match the release authorization |
| Reviewer-authorization digest | Digest of the authorized reviewer/key mapping |

The selector repository path only locates Git objects. It does not make those
objects trusted. The release-authority signature and externally pinned
authority-key fingerprint are authoritative.

## Source readiness

Every source is currently **NO-GO**. The table describes reusable code, not
freeze-grade readiness.

| Source | Status | Reusable local code | Blocking requirement |
| --- | --- | --- | --- |
| Terminal-Bench 2.1 | NO-GO | Trusted-tree dependency bundle, locked corpus loader, runtime adapter, official verifier bridge, replay-resistant evidence verifier | Reconcile the current `install-windows-3.11` official-lock/material mismatch; replace the checked-in NO-GO trust anchor with a release-security-published campaign/cutoff/authority set and exact readiness, quarantine, and prior-attempt ledger heads; provide trusted 89-task OCI manifest/platform evidence and the signed one-shot receipt snapshot |
| SWE-bench Verified | NO-GO | Lock, loader, environment evaluator | Implement the dedicated adapter; stage pinned cache and repositories; bind parquet rows, checkout/dependency closure, readiness, quarantine, and attempts |
| BFCL | NO-GO | Lock, loader, official checker adapter | Implement the dedicated adapter; stage the Gorilla checkout and evaluator environment; bind checkout, shim, readiness, quarantine, and attempts |
| Tau2 | NO-GO | Loader and native bridge | Implement the dedicated adapter and standalone source lock; stage checkout and simulator configuration; bind task signatures, readiness, quarantine, and attempts |
| WebArena | NO-GO | Loader, partial official evaluator, Docker factory | Implement the dedicated adapter; extend to at least three policy-eligible sites and complete official evaluator coverage; stage runtime and trusted ledgers |
| GAIA | NO-GO | Validation lock, loader, faithful scorer | Implement the dedicated adapter; acquire gated corpus and attachments; bind live-web readiness, quarantine, and attempts |
| Coding bench | NO-GO | Lock, loader, Docker evaluator | Implement the dedicated adapter; stage pinned caches; bind official rows/tests, image/package readiness, quarantine, and attempts |
| Spider 2 | NO-GO | Shared lock, loader, evaluator | Implement the dedicated adapter; stage checkout and databases; hash-bind databases, gold files, support documents, readiness, quarantine, and attempts |
| AssistantBench | NO-GO | Shared lock, loader, official scorer | Implement the dedicated adapter; stage cache and scorer environment; enforce rows digest and difficulty coverage; bind live-web readiness, quarantine, and attempts |
| Toolathlon | NO-GO | Lock, loader, environment evaluator | Implement the dedicated adapter; stage checkout; close workspace/runtime hash coverage; bind MCP readiness, quarantine, and attempts |

An adapter may be coded before its private or gated source is staged, but it
must fail closed. It must not emit a candidate pool from synthetic,
operator-authored, incomplete, or unsigned evidence.

For Terminal-Bench 2.1, the checked-in
`tools/final-50-sources/terminal-bench-2-1-trust-anchor.json` is deliberately a
NO-GO placeholder. Production evidence must be bound to the trusted release
tree and fixes the campaign id, source revision, evidence cutoff, selection
freeze time, authority set, and exact head of each readiness, quarantine, and
prior-attempt ledger. Every receipt is signed by a key in that pinned authority
set, names the same campaign and cutoff, and cannot be newer than the cutoff.
The one-shot snapshot signs the hashes of all three exact receipts. An older
otherwise valid ledger head, future receipt, newly introduced key, undeclared
runtime dependency, or mismatched official lock fails closed.

## Required order

The order below is mandatory. Skipping or reordering a trust step invalidates
the campaign.

1. Stage all ten pinned benchmark sources and private grader dependencies.
2. Initialize one append-only registry handle with its fixed directory and
   signing identity, record its exposed `registryRootIdentitySha256`, then
   allocate the campaign id once. Never create a second registry namespace to
   retry the campaign.
3. Commit the immutable release candidate and independently resolve its Git
   commit, tree, trusted-launcher bytes, selector bundle, build, model,
   composition, tool, and target-host Node digests.
4. Generate complete source evidence bound to that release commit and tree,
   then independently resolve the source-lock-set digest for the signed release
   authorization.
5. Build the canonical candidate artifacts programmatically with
   `buildFinal50CanonicalArtifacts`, then encode the selector input with
   `canonicalFinal50ArtifactIndexBytes`.
6. Release security signs one canonical
   `omega-final-50-release-authorization/v1` artifact binding every root from
   steps 2 through 5. Publish the authority-key fingerprint through a separate
   trusted channel.
7. Run selector phase one to validate the complete pool and create the
   precommitment. Do not generate entropy before this artifact is published.
8. Atomically publish the exact precommitment and obtain its signed publication
   receipt from the trusted registry.
9. Ask that same registry handle to issue selection entropy. The registry, not
   the operator, generates the 256-bit draw, atomically persists it, and returns
   the exact canonical `omega-final-50-selection-entropy/v2` bytes together
   with the signed one-shot issuance receipt. A second issuance or abandoned
   draw makes the campaign non-passing.
10. Run selector phase two with the exact phase-one artifact and signed registry
   evidence.
11. Build the unsigned freeze payload with
    `prepareFinal50UnsignedApprovalPayload`.
12. Obtain two independently authorized Ed25519 approvals over the exact
    approval payload.
13. Attach approvals with `attachFinal50SignedApprovals` and run the independent
    semantic validator with every exact artifact and external root.
14. Only after all checks pass, execute each frozen task once on its assigned
    surface.
15. Seal all 50 attempt records, private grades, cleanup evidence, and the
    campaign root before computing release results.

The artifact-index file currently comes from the programmatic artifact builder
and index encoder. There is no command that discovers or invents source
evidence.

## Exact selector inputs

Do not run these commands while any source remains NO-GO. They select and expose
the task identities even though they do not execute benchmarks.

The selector artifact index is canonical protocol
`omega-final-50-selector-artifact-index/v1`. It contains exact
`releaseInputBytes`, `policyBytes`, and these `selectionArtifacts` fields:

- `candidateManifestBytes` and `sourceLockSetBytes`;
- byte maps `sourceLockBytes`, `officialSourceSnapshotBytes`,
  `eligibilityExtractorBytes`, `readinessSnapshotBytes`,
  `quarantineLedgerBytes`, and `priorAttemptLedgerBytes`; and
- byte maps `taskMaterialBytes`, `promptBytes`, `taskPayloadBytes`, and
  `evaluatorImplementationBytes`.

Release security supplies these values independently of the operator package:

```sh
ARTIFACT_INDEX=/secure/final50/selector-artifact-index.json
PRECOMMITMENT=/secure/final50/precommitment.json
PRECOMMIT_PUBLICATION_RECEIPT=/secure/final50/precommit-publication-receipt.json
SELECTION_ENTROPY=/secure/final50/selection-entropy-v2.json
SELECTION_ISSUANCE_RECEIPT=/secure/final50/selection-issuance-receipt.json
REGISTRY_PUBLIC_KEY_SPKI=/secure/final50/registry-public-key.spki.der
RELEASE_AUTHORIZATION=/secure/final50/release-authorization.json
RELEASE_AUTHORIZATION_AUTHORITY_SPKI=/secure/final50/release-authority.spki.der
RELEASE_REPOSITORY=/trusted/git/omega.git
TRUSTED_LAUNCHER_SHA256=replace-from-signed-release-authorization
TRUSTED_NODE_SHA256=replace-from-signed-release-authorization
TRUSTED_SELECTOR_SHA256=replace-from-release-security
TRUSTED_RELEASE_GIT_COMMIT=replace-from-release-security
TRUSTED_RELEASE_GIT_TREE=replace-from-release-security
TRUSTED_RELEASE_AUTHORITY_FINGERPRINT_SHA256=replace-from-separate-trusted-channel
```

`TRUSTED_SELECTOR_SHA256` is the digest of canonical protocol
`omega-final-50-selector-dependency-bundle/v1`, containing exact bytes and
digests for `tools/final-50-selector.mjs` and
`tools/final-50-release-gate/final50-validator.mjs`. It is not the
digest of the selector file alone. The repository path only locates immutable
Git objects; the signed release authorization fixes the commit and tree.

The release supervisor must itself hash
`tools/final-50-trusted-launcher.cjs`, compare it with
`TRUSTED_LAUNCHER_SHA256`, and start it with an empty `NODE_OPTIONS` and no Node
`execArgv`. The launcher verifies its own bytes again, the exact Node
executable, signed release authorization, nested Git objects, its trusted-tree
blob, and the selector/validator bundle. It materializes exact Node and selector
bytes in a private checkout, starts the selector with a scrubbed environment,
and sends a one-use fd-3 attestation binding the child PID and full argv. A
shell alias, working-tree selector, preload, loader, inspector, or
operator-selected module path is not authorized. Same-user descriptor forgery
and process-supervisor compromise are outside a JavaScript bootstrap's
enforceable boundary; the OS supervisor must restrict this launch path.

This JavaScript bootstrap is not release provenance by itself. A preload can
run before JavaScript inspects `process.execArgv`, and `nodeSha256` currently
binds only `process.execPath`, not a dynamically loaded `libnode` or other
non-system libraries. Before GO, a native supervisor must verify a canonical,
read-only Node runtime closure, construct the child environment without
`NODE_*`, `LD_*`, or `DYLD_*` injection, and sign an execution receipt whose
stdout digest binds the exact precommitment or selection artifact. Until that
receipt is validated by the registry and freeze verifier, direct library or CLI
output is test infrastructure only.

Phase one writes the exact canonical precommitment artifact to stdout. The
trusted launcher is mandatory; invoking the selector file directly is not a
release operation:

```sh
node tools/final-50-trusted-launcher.cjs \
  --trusted-launcher-sha256 "$TRUSTED_LAUNCHER_SHA256" \
  --trusted-node-sha256 "$TRUSTED_NODE_SHA256" \
  --trusted-repository-path "$RELEASE_REPOSITORY" \
  --trusted-release-git-commit "$TRUSTED_RELEASE_GIT_COMMIT" \
  --trusted-release-git-tree "$TRUSTED_RELEASE_GIT_TREE" \
  --trusted-selector-sha256 "$TRUSTED_SELECTOR_SHA256" \
  --release-authorization "$RELEASE_AUTHORIZATION" \
  --release-authorization-authority-spki \
    "$RELEASE_AUTHORIZATION_AUTHORITY_SPKI" \
  --trusted-release-authorization-authority-fingerprint-sha256 \
    "$TRUSTED_RELEASE_AUTHORITY_FINGERPRINT_SHA256" \
  -- precommit \
  --artifact-index "$ARTIFACT_INDEX" \
  > "$PRECOMMITMENT"
```

`tools/final-50-registry.mjs` intentionally has no operator CLI. A hardened
release-security process first calls `createFinal50Registry` with exactly
`registryDirectory`, `registryPrivateKeyPkcs8Bytes`,
`registryPublicKeySpkiBytes`, and
`trustedRegistryPublicKeyFingerprintSha256`. The returned immutable handle
binds that directory and signing identity for every operation and exposes the
exact signed-root digest as `registryRootIdentitySha256`. Calling
`publishFinal50Precommitment` on the handle with
`precommitmentArtifactBytes` and `publisher` returns the
canonical signed
`omega-final-50-precommit-publication-receipt/v1` bytes and atomically records
them. The registry generates `publishedAt`; callers cannot assert registry
time. Publication uniqueness is keyed by `campaignId`, not by a caller-selected
directory or precommitment tuple.

Initialization creates a signed `.final50-registry-root.json` and an exact
parent-side anchor keyed by the canonical registry path and signing-key
fingerprint. The identity binds the path, device, inode, nonce, and key. Keep
the registry directory and its parent on one durable local filesystem; do not
move, copy, symlink, restore, or recreate either identity file. Replacement is
a fail-closed campaign error, not a recovery path.

Each publication and issuance first creates a parent-side exclusive campaign
claim keyed by the signed root identity, operation, and campaign id. The root
state and parent claim are independent durable copies. Missing, replaced, or
inconsistent state fails closed; it does not authorize repair or another draw.
Deleting both append-only copies or rolling back the filesystem is a compromise
of the secured registry deployment, not an operation this JavaScript library
can distinguish from a new machine.

The file-backed registry is contract-test infrastructure. Production must put
issuance behind an authenticated release-security service and mirror the
campaign claim into a separately administered append-only or WORM store that
the signer client, benchmark runner, and other same-UID processes cannot delete.
The `publisher` and `issuer` strings are receipt metadata, not authentication.

After publication, call `issueFinal50SelectionEntropy` on the same handle with
exactly `precommitmentArtifactBytes`,
`precommitPublicationReceiptBytes`, and `issuer`. The caller supplies no
entropy or registry timestamp. After atomically claiming the campaign, the
registry generates `issuedAt`, 32 random bytes, and `consumedAt`, then returns
`{selectionEntropyBytes, selectionIssuanceReceiptBytes}`. Both artifacts are
persisted under the campaign id, and a second issuance fails even when another
precommitment is supplied. A backward registry clock fails closed.

Phase two verifies the trusted key, both signatures, all byte bindings, and the
one-shot sequence before writing the selection fragment to stdout:

```sh
node tools/final-50-trusted-launcher.cjs \
  --trusted-launcher-sha256 "$TRUSTED_LAUNCHER_SHA256" \
  --trusted-node-sha256 "$TRUSTED_NODE_SHA256" \
  --trusted-repository-path "$RELEASE_REPOSITORY" \
  --trusted-release-git-commit "$TRUSTED_RELEASE_GIT_COMMIT" \
  --trusted-release-git-tree "$TRUSTED_RELEASE_GIT_TREE" \
  --trusted-selector-sha256 "$TRUSTED_SELECTOR_SHA256" \
  --release-authorization "$RELEASE_AUTHORIZATION" \
  --release-authorization-authority-spki \
    "$RELEASE_AUTHORIZATION_AUTHORITY_SPKI" \
  --trusted-release-authorization-authority-fingerprint-sha256 \
    "$TRUSTED_RELEASE_AUTHORITY_FINGERPRINT_SHA256" \
  -- select \
  --artifact-index "$ARTIFACT_INDEX" \
  --precommitment "$PRECOMMITMENT" \
  --precommit-publication-receipt "$PRECOMMIT_PUBLICATION_RECEIPT" \
  --selection-entropy "$SELECTION_ENTROPY" \
  --selection-issuance-receipt "$SELECTION_ISSUANCE_RECEIPT" \
  --registry-public-key-spki "$REGISTRY_PUBLIC_KEY_SPKI"
```

The resulting manifest selection must contain
`precommitPublicationReceiptSha256`, `selectionEntropySha256`,
`selectionIssuanceReceiptSha256`, and
`registryPublicKeyFingerprintSha256` plus
`registryRootIdentitySha256`. The entropy digest is receipt-bound manifest
data, not an independently trusted digest.

## Freeze API boundary

The assembly APIs deliberately do not generate entropy, sign registry
receipts, sign reviewer approvals, execute tasks, or grade results:

```js
import {
  attachFinal50SignedApprovals,
  prepareFinal50UnsignedApprovalPayload
} from "../final-50-freeze.mjs";
```

Release-security and reviewer signing systems must show and sign the exact
canonical bytes returned by the preceding phase. They must never reserialize a
similar object.

The independent semantic validator receives these exact byte inputs:

- policy and canonical selector dependency bundle;
- candidate manifest, source-lock set, every source lock, and every source,
  readiness, quarantine, prior-attempt, task, prompt, payload, and evaluator
  artifact named by those locks;
- precommitment artifact, signed precommit publication receipt, entropy-v2
  artifact, signed one-shot issuance receipt, and canonical DER SPKI registry
  public key;
- signed release-authorization bytes, canonical DER SPKI release-authority
  public key, and the separately pinned release-authority key fingerprint;
- build manifest, model configuration, composition definition, tool inventory,
  and reviewer authorization; and
- the signed freeze manifest.

Its only verifier roots outside those exact artifacts are the
release-authorization authority fingerprint and reviewer-authorization digest.
The verified release-authorization statement supplies the campaign, launcher,
Node, release commit and tree, selector bundle, source-lock set, registry key
and root identity, policy, build, model, composition, and tool digests. There
is no bare trusted entropy digest or operator-supplied duplicate of a signed
release root.

## Execution NO-GO checklist

Do not start the Final-50 campaign unless every item is true:

- [ ] Ten dedicated source adapters produce complete pools from authoritative
      evidence.
- [ ] Every source has at least five eligible tasks after quarantine and all
      prior attempts are removed.
- [ ] The source-lock-set, release commit and tree, launcher, Node, selector
      bundle, registry key and root identity, policy, build, model, composition,
      and tool digests have been independently resolved and are bound by one
      signed canonical release authorization.
- [ ] The release authorization verifies under an authority-key fingerprint
      obtained through a separate trusted channel.
- [ ] Selection runs only through the trusted launcher with the authorized Node
      runtime closure and a native-supervisor receipt proving no loader, preload,
      inspector, or runtime-option injection.
- [ ] The precommit publication and one-shot entropy issuance receipts are
      signed by the trusted registry key and bind the authorized registry root
      identity.
- [ ] The registry signer authenticates its caller and its campaign claim is
      durable in separately administered append-only or WORM storage.
- [ ] The candidate selection and 17/17/16 surface assignment recompute.
- [ ] The TUI, web chat, and managed-agent launchers emit the same canonical
      controller contract.
- [ ] Every task starts with a fresh sandbox, browser profile, memory namespace,
      tenant, and workspace.
- [ ] No artificial token, cost, turn, or operation limit is configured.
- [ ] Private graders and evidence paths are inaccessible to the agent.
- [ ] Managed execution consumes the captured task snapshot; it never reopens a
      mutable benchmark dataset after the task binding is issued.
- [ ] A Final-50 Terminal-Bench task is minted only from complete signed freeze
      validation. Caller-injected Docker runners, binaries, images, contexts,
      and evaluator substitutions are rejected.
- [ ] Terminal-Bench provisioning has a fresh task-owned workspace and exact
      task material, payload, prompt, evaluator, and runtime binding. A pass
      requires the official reward of `1` and a successful post-run inspection
      of the bound verifier container.
- [ ] The managed runtime enforces and attests the per-workspace storage quota.
      This is currently a hard NO-GO for the portable Docker path.
- [ ] Two authorized reviewers have signed the exact approval payload.
- [ ] The independent freeze validator reports zero errors.
- [ ] No selected task has been attempted.

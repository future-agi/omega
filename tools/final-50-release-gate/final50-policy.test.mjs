import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign
} from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  FINAL50_SOURCES,
  FINAL50_SOURCE_RULES,
  assertAndSnapshotValidFinal50FreezeManifest,
  assertValidFinal50FreezeManifest,
  canonicalizeFinal50Json,
  deriveFinal50ApprovalPayloadSha256,
  deriveFinal50CandidateRank,
  deriveFinal50JobSignature,
  deriveFinal50Precommitment,
  deriveFinal50Seed,
  final50ApprovalMessage,
  final50SurfacePlan,
  selectFinal50Candidates,
  sha256Hex,
  validateFinal50FreezeManifest,
  validateFinal50SelectionInputs,
  validateFinal50UnsignedFreezeManifest,
  verifyFinal50ReleaseAuthorization
} from "./final50-validator.mjs";

const here = new URL(".", import.meta.url);
const readLocal = (name) => readFile(new URL(name, here));
const bytes = (value) => Buffer.from(value, "utf8");
const hash = (label) => sha256Hex(bytes(label));
const canonicalBytes = (value) => bytes(canonicalizeFinal50Json(value));
const independentSha256 = (value) =>
  createHash("sha256").update(value).digest("hex");
const MAX_RELEASE_AUTHORIZATION_BYTES = 64 * 1024;
const MAX_FINAL50_ARTIFACT_BYTES = 16 * 1024 * 1024;

const reviewerKeys = [
  reviewerKey("reviewer-a", "reviewer-a-key"),
  reviewerKey("reviewer-b", "reviewer-b-key")
];
const fixture = await createFixture();
const { manifest, artifacts, candidateManifest } = fixture;
const schema = JSON.parse(await readLocal("freeze-manifest.schema.json"));

const independentPrecommitment = independentSha256(
  "omega-final-50/precommitment/v1\n"
  + independentCanonicalJson({
    campaignId: manifest.selection.campaignId,
    launcherSha256: manifest.release.launcherSha256,
    nodeSha256: manifest.release.nodeSha256,
    releaseGitCommit: manifest.release.gitCommit,
    releaseGitTree: manifest.release.gitTree,
    buildArtifactSha256: manifest.release.buildArtifactSha256,
    agentCompositionFingerprint:
      manifest.release.agentCompositionFingerprint,
    parityProfile: manifest.release.parityProfile,
    model: manifest.release.model,
    policySha256: manifest.policy.sha256,
    selectorSha256: manifest.selection.selectorSha256,
    sourceLockSetSha256: manifest.selection.sourceLockSetSha256,
    candidateManifestSha256: manifest.selection.candidateManifestSha256,
    registryPublicKeyFingerprintSha256:
      manifest.selection.registryPublicKeyFingerprintSha256,
    registryRootIdentitySha256:
      manifest.selection.registryRootIdentitySha256,
    releaseAuthorizationSha256:
      manifest.selection.releaseAuthorizationSha256,
    releaseAuthorizationAuthorityFingerprintSha256:
      manifest.selection.releaseAuthorizationAuthorityFingerprintSha256,
    thresholds: manifest.thresholds
  })
);
assert.equal(
  deriveFinal50Precommitment(manifest),
  independentPrecommitment,
  "precommitment must match the literal policy preimage"
);
assert.equal(
  deriveFinal50Seed(manifest),
  independentSha256(
    "omega-final-50/v1\n"
    + `${manifest.selection.precommitmentSha256}\n`
    + manifest.selection.entropyHex
  ),
  "seed must match the literal policy preimage"
);
const independentCandidate = candidateManifest.candidates[0];
assert.equal(
  deriveFinal50CandidateRank(
    manifest.selection.derivedSeedSha256,
    independentCandidate.taskMaterialSha256
  ),
  independentSha256(
    "omega-final-50/rank/v1\n"
    + `${manifest.selection.derivedSeedSha256}\n`
    + independentCandidate.taskMaterialSha256
  ),
  "candidate rank must match the literal policy preimage"
);
assert.equal(
  deriveFinal50JobSignature(independentCandidate),
  independentSha256(
    "omega-final-50/semantic-job-signature/v1\n"
    + independentCanonicalJson({
      jobVariantSignature:
        independentCandidate.diversityKeys.jobVariantSignature
    })
  ),
  "job signature must match the literal policy preimage"
);
const independentApprovalPayload = structuredClone(manifest);
delete independentApprovalPayload.approvals;
delete independentApprovalPayload.selection.approvalPayloadSha256;
assert.equal(
  deriveFinal50ApprovalPayloadSha256(manifest),
  independentSha256(independentCanonicalJson(independentApprovalPayload)),
  "approval payload must match the literal policy projection"
);

assert.equal(schema.properties.thresholds.properties.minimumHeadlinePasses.minimum, 40);
assert.equal(schema.properties.thresholds.properties.minimumPassesPerSource.minimum, 3);
assert.equal(schema.properties.thresholds.properties.minimumPassRatePerSurface.minimum, 0.75);
assert.equal(schema.properties.selection.properties.campaignId.maxLength, 128);
assert.ok(schema.properties.release.required.includes("parityProfile"));
assert.ok(schema.properties.release.required.includes("launcherSha256"));
assert.ok(schema.properties.release.required.includes("nodeSha256"));
assert.ok(schema.properties.selection.required.includes("reviewerAuthorizationSha256"));
assert.ok(schema.properties.selection.required.includes("selectionEntropySha256"));
assert.ok(schema.properties.selection.required.includes("precommitPublicationReceiptSha256"));
assert.ok(schema.properties.selection.required.includes("selectionIssuanceReceiptSha256"));
assert.ok(schema.properties.selection.required.includes("registryPublicKeyFingerprintSha256"));
assert.ok(schema.properties.selection.required.includes("registryRootIdentitySha256"));
assert.ok(schema.properties.selection.required.includes("precommitmentSha256"));
assert.ok(schema.properties.selection.required.includes("campaignId"));
assert.ok(schema.properties.selection.required.includes("releaseAuthorizationSha256"));
assert.ok(schema.properties.selection.required.includes(
  "releaseAuthorizationAuthorityFingerprintSha256"
));
assert.ok(!schema.properties.selection.required.includes("firstValidOutputAttestationSha256"));
assert.equal(
  schema.properties.selection.properties.selectorPath.const,
  "tools/final-50-selector.mjs"
);
assert.ok(schema.$defs.ParityProfile.required.includes("profileId"));
assert.equal(schema.$defs.SurfaceParity.properties.rsiEnabled.const, false);
assert.equal(
  schema.$defs.ParityProfile.properties.controllerReceiptProtocol.const,
  "omega-alpha-parity-receipt/v4"
);
assert.match(
  schema.$defs.JobSignature.description,
  /omega-final-50\/semantic-job-signature\/v1/
);
assert.deepEqual(
  validateSchemaFixture(schema, manifest),
  [],
  "the complete semantic fixture must satisfy freeze-manifest.schema.json"
);
const schemaRequiredMutation = structuredClone(manifest);
delete schemaRequiredMutation.selection.registryRootIdentitySha256;
assert.ok(
  validateSchemaFixture(schema, schemaRequiredMutation).some(
    (issue) =>
      issue.path === "$.selection.registryRootIdentitySha256"
      && /required/.test(issue.message)
  ),
  "the schema checker must reject a missing schema-required field"
);
const schemaCampaignLengthMutation = structuredClone(manifest);
schemaCampaignLengthMutation.selection.campaignId = "a".repeat(129);
assert.ok(
  validateSchemaFixture(schema, schemaCampaignLengthMutation).some(
    (issue) =>
      issue.path === "$.selection.campaignId"
      && /maxLength 128/.test(issue.message)
  ),
  "the schema checker must reject an oversized campaignId"
);
const unknownSchemaKeyword = structuredClone(schema);
unknownSchemaKeyword.unsupportedValidationKeyword = true;
assert.ok(
  validateSchemaFixture(unknownSchemaKeyword, manifest).some(
    (issue) => issue.path === "$"
      && /unsupported schema keyword/.test(issue.message)
  ),
  "the schema checker must reject schema keywords outside its supported vocabulary"
);

await assertValidFinal50FreezeManifest(manifest, artifacts);
const selectionInputArtifacts = {
  ...artifacts,
  trustedSourceLockSetSha256:
    fixture.releaseAuthorizationStatement.sourceLockSetSha256
};
assert.deepEqual(
  validateFinal50SelectionInputs(selectionInputArtifacts),
  [],
  "complete canonical selection inputs must validate before entropy use"
);

const untrustedSelectionInputs = { ...selectionInputArtifacts };
delete untrustedSelectionInputs.trustedSourceLockSetSha256;
assert.ok(
  validateFinal50SelectionInputs(untrustedSelectionInputs).some(
    ({ path, message }) =>
      path === "artifacts.trustedSourceLockSetSha256"
      && /trusted source-lock-set digest/.test(message)
  )
);

const sharedCandidateBytes = new SharedArrayBuffer(
  artifacts.candidateManifestBytes.byteLength
);
new Uint8Array(sharedCandidateBytes).set(artifacts.candidateManifestBytes);
assert.ok(
  validateFinal50SelectionInputs({
    ...artifacts,
    candidateManifestBytes: new Uint8Array(sharedCandidateBytes)
  }).some(
    ({ path, message }) =>
      path === "artifacts.candidateManifestBytes"
      && /shared-memory byte input is not allowed/.test(message)
  ),
  "shared-memory artifact bytes must fail before validation or hashing"
);

class MaskedSharedBytes extends Uint8Array {
  get buffer() {
    return new ArrayBuffer(0);
  }
}

const maskedSharedBacking = new SharedArrayBuffer(
  artifacts.candidateManifestBytes.byteLength
);
const maskedSharedBytes = new MaskedSharedBytes(maskedSharedBacking);
maskedSharedBytes.set(artifacts.candidateManifestBytes);
Atomics.store(new Uint8Array(maskedSharedBacking), 0, 0x7b);
assert.ok(
  validateFinal50SelectionInputs({
    ...artifacts,
    candidateManifestBytes: maskedSharedBytes
  }).some(
    ({ path, message }) =>
      path === "artifacts.candidateManifestBytes"
      && /shared-memory byte input is not allowed/.test(message)
  ),
  "a typed-array subclass cannot hide a mutable SharedArrayBuffer behind .buffer"
);

class ThrowingBufferAccessorBytes extends Uint8Array {
  get buffer() {
    throw new Error("untrusted accessor must never be read");
  }
}

const privateBacking = new ArrayBuffer(
  artifacts.candidateManifestBytes.byteLength
);
new Uint8Array(privateBacking).set(artifacts.candidateManifestBytes);
assert.deepEqual(
  validateFinal50SelectionInputs({
    ...artifacts,
    trustedSourceLockSetSha256:
      fixture.releaseAuthorizationStatement.sourceLockSetSha256,
    candidateManifestBytes: new ThrowingBufferAccessorBytes(privateBacking)
  }),
  [],
  "byte cloning must use typed-array intrinsics rather than a subclass .buffer accessor"
);

const accessorArtifactInput = { ...artifacts };
Object.defineProperty(accessorArtifactInput, "candidateManifestBytes", {
  enumerable: true,
  get() {
    throw new Error("artifact accessors must never run");
  }
});
assert.ok(
  validateFinal50SelectionInputs(accessorArtifactInput).some(
    ({ path, message }) =>
      path === "artifacts.candidateManifestBytes"
      && /must not use accessors/.test(message)
  ),
  "artifact object accessors must be rejected without invocation"
);

const unsignedManifest = structuredClone(manifest);
unsignedManifest.approvals = [];
assert.deepEqual(
  await validateFinal50UnsignedFreezeManifest(unsignedManifest, artifacts),
  [],
  "unsigned validation must retain all non-signature freeze checks"
);
assert.ok(
  (await validateFinal50FreezeManifest(unsignedManifest, artifacts)).some(
    ({ path, message }) =>
      path === "approvals"
      && /exactly every independently authorized reviewer/.test(message)
  ),
  "signed validation must remain strict"
);
assert.ok(
  (await validateFinal50UnsignedFreezeManifest(manifest, artifacts)).some(
    ({ path, message }) =>
      path === "approvals" && /exactly empty/.test(message)
  ),
  "unsigned validation must reject supplied approvals"
);
const unsignedBadApprovalPayload = structuredClone(unsignedManifest);
unsignedBadApprovalPayload.selection.approvalPayloadSha256 = hash(
  "wrong-unsigned-approval-payload"
);
assert.ok(
  (await validateFinal50UnsignedFreezeManifest(
    unsignedBadApprovalPayload,
    artifacts
  )).some(({ path }) => path === "selection.approvalPayloadSha256"),
  "unsigned validation must still recompute the approval payload digest"
);

const nonFiniteDiversity = structuredClone(candidateManifest);
nonFiniteDiversity.candidates.find(
  ({ source }) => source === "gaia"
).diversityKeys.level = Number.NaN;
assert.ok(
  selectFinal50Candidates(
    nonFiniteDiversity,
    manifest.selection.derivedSeedSha256
  ).errors.some(({ message }) =>
    /number value must be finite and not negative zero/.test(message)),
  "the normative selector must reject non-finite diversity metadata"
);

const malformedSemanticFingerprint = structuredClone(candidateManifest);
malformedSemanticFingerprint.candidates[0]
  .diversityKeys.jobVariantSignature = "not normalized";
assert.ok(
  selectFinal50Candidates(
    malformedSemanticFingerprint,
    manifest.selection.derivedSeedSha256
  ).errors.some(({ path, message }) =>
    path.endsWith(".diversityKeys.jobVariantSignature")
    && /cross-source semantic fingerprint/.test(message)),
  "the shared semantic fingerprint must be normalized before ranking"
);
const caseAliasSemanticFingerprint = structuredClone(candidateManifest);
caseAliasSemanticFingerprint.candidates[0]
  .diversityKeys.jobVariantSignature = "Case-Alias";
assert.ok(
  selectFinal50Candidates(
    caseAliasSemanticFingerprint,
    manifest.selection.derivedSeedSha256
  ).errors.some(({ path, message }) =>
    path.endsWith(".diversityKeys.jobVariantSignature")
    && /strict lowercase canonical/.test(message)),
  "case aliases must not create a second semantic variant spelling"
);

const crossSourceDuplicates = structuredClone(candidateManifest);
const earlierSemanticFingerprints = crossSourceDuplicates.candidates
  .filter(({ source }) => source === "terminal-bench-2.1")
  .slice(0, 2)
  .map(({ diversityKeys }) => diversityKeys.jobVariantSignature);
const laterSemanticCandidates = crossSourceDuplicates.candidates
  .filter(({ source }) => source === "swe-bench-verified")
  .slice(0, 2);
laterSemanticCandidates.forEach((candidate, index) => {
  candidate.diversityKeys.jobVariantSignature =
    earlierSemanticFingerprints[index];
});
const crossSourceSelection = selectFinal50Candidates(
  crossSourceDuplicates,
  manifest.selection.derivedSeedSha256
);
assert.ok(
  crossSourceSelection.errors.some(({ path, message }) =>
    path === "candidateManifest.swe-bench-verified"
    && /cannot select five signatures/.test(message)),
  "semantic duplicates accepted by an earlier source must make later quota fail"
);
assert.equal(
  crossSourceSelection.selected.filter(({ candidate }) =>
    candidate.source === "swe-bench-verified").length,
  0,
  "a source that misses quota must not be partially accepted"
);

const mixedCaseTieManifest = structuredClone(candidateManifest);
const mixedCaseCandidates = mixedCaseTieManifest.candidates.filter(
  ({ source }) => source === "terminal-bench-2.1"
);
mixedCaseCandidates[0].sourceTaskId = "alpha";
mixedCaseCandidates[1].sourceTaskId = "Alpha";
mixedCaseCandidates[1].taskMaterialSha256 =
  mixedCaseCandidates[0].taskMaterialSha256;
const mixedCaseSelection = selectFinal50Candidates(
  mixedCaseTieManifest,
  manifest.selection.derivedSeedSha256
);
assert.deepEqual(mixedCaseSelection.errors, []);
const mixedCaseOrder = mixedCaseSelection.selected
  .filter(({ candidate }) => candidate.source === "terminal-bench-2.1")
  .map(({ candidate }) => candidate.sourceTaskId);
assert.ok(
  mixedCaseOrder.indexOf("Alpha") < mixedCaseOrder.indexOf("alpha"),
  "rank ties must use deterministic code-unit/UTF-8 lexical order"
);

const wrongSelectorPath = structuredClone(manifest);
wrongSelectorPath.selection.selectorPath = "tools/copied-selector.mjs";
resign(wrongSelectorPath);
await expectInvalid(
  wrongSelectorPath,
  artifacts,
  /must be exactly tools\/final-50-selector\.mjs/
);

const rerolledCandidateDigest = structuredClone(manifest);
rerolledCandidateDigest.selection.candidateManifestSha256 = hash(
  "different-candidate-pool"
);
assert.equal(
  deriveFinal50Seed(rerolledCandidateDigest),
  manifest.selection.derivedSeedSha256,
  "candidate-pool edits cannot reroll ranks without changing the precommitment"
);

const changedPrecommitment = structuredClone(manifest);
changedPrecommitment.selection.precommitmentSha256 = hash(
  "operator-chosen-precommitment"
);
changedPrecommitment.selection.derivedSeedSha256 =
  deriveFinal50Seed(changedPrecommitment);
resign(changedPrecommitment);
await expectInvalid(
  changedPrecommitment,
  artifacts,
  /must match the frozen selection precommitment|does not recompute/
);

const changedEntropy = structuredClone(manifest);
changedEntropy.selection.entropyHex = hash("operator-chosen-entropy");
changedEntropy.selection.derivedSeedSha256 = deriveFinal50Seed(changedEntropy);
resign(changedEntropy);
await expectInvalid(
  changedEntropy,
  artifacts,
  /must match the entropy committed by the freeze manifest/
);

assert.equal(
  deriveFinal50ApprovalPayloadSha256({
    ...structuredClone(manifest),
    selection: {
      ...manifest.selection,
      approvalPayloadSha256: "f".repeat(64)
    },
    approvals: []
  }),
  manifest.selection.approvalPayloadSha256,
  "approval digest must omit both recursive fields"
);

await expectInvalid(structuredClone(manifest), {}, /independent artifact bytes are required/);

const firstSource = FINAL50_SOURCES[0];
const firstCandidate = candidateManifest.candidates[0];
const firstArtifactKey =
  `${firstCandidate.source}\0${firstCandidate.sourceTaskId}`;
for (const [field, key] of [
  ["sourceLockBytes", firstSource],
  ["officialSourceSnapshotBytes", firstSource],
  ["eligibilityExtractorBytes", firstSource],
  ["readinessSnapshotBytes", firstSource],
  ["quarantineLedgerBytes", firstSource],
  ["priorAttemptLedgerBytes", firstSource],
  ["evaluatorImplementationBytes", firstCandidate.evaluator.implementation],
  ["taskMaterialBytes", firstArtifactKey],
  ["taskPayloadBytes", firstArtifactKey],
  ["promptBytes", firstArtifactKey]
]) {
  await expectInvalid(
    manifest,
    {
      ...artifacts,
      [field]: {
        ...artifacts[field],
        [key]: Buffer.alloc(0)
      }
    },
    /independent artifact bytes are required/
  );
}

await expectInvalid(
  manifest,
  {
    ...artifacts,
    ignoredEvidenceBytes: bytes("unapproved artifact")
  },
  /unknown artifact field/
);

const surplusArtifactEntries = {
  ...artifacts,
  sourceLockBytes: {
    ...artifacts.sourceLockBytes,
    "surplus-source": bytes("surplus")
  },
  officialSourceSnapshotBytes: {
    ...artifacts.officialSourceSnapshotBytes,
    "surplus-source": bytes("surplus")
  },
  eligibilityExtractorBytes: {
    ...artifacts.eligibilityExtractorBytes,
    "surplus-source": bytes("surplus")
  },
  readinessSnapshotBytes: {
    ...artifacts.readinessSnapshotBytes,
    "surplus-source": bytes("surplus")
  },
  quarantineLedgerBytes: {
    ...artifacts.quarantineLedgerBytes,
    "surplus-source": bytes("surplus")
  },
  priorAttemptLedgerBytes: {
    ...artifacts.priorAttemptLedgerBytes,
    "surplus-source": bytes("surplus")
  },
  evaluatorImplementationBytes: {
    ...artifacts.evaluatorImplementationBytes,
    "surplus-evaluator": bytes("surplus")
  },
  taskMaterialBytes: {
    ...artifacts.taskMaterialBytes,
    "surplus-task": bytes("surplus")
  },
  taskPayloadBytes: {
    ...artifacts.taskPayloadBytes,
    "surplus-task": bytes("surplus")
  },
  promptBytes: {
    ...artifacts.promptBytes,
    "surplus-task": bytes("surplus")
  }
};
const surplusArtifactIssues = await validateFinal50FreezeManifest(
  manifest,
  surplusArtifactEntries
);
assert.equal(
  surplusArtifactIssues.filter(({ message }) =>
    /must contain exactly the approved artifact entries/.test(message)
  ).length,
  10,
  "every artifact map must reject surplus entries"
);

await expectInvalid(
  manifest,
  {
    ...artifacts,
    policyBytes: Buffer.alloc(MAX_FINAL50_ARTIFACT_BYTES + 1)
  },
  /artifact must not exceed 16777216 bytes \(16 MiB\)/
);

const atPerFileLimit = Buffer.alloc(MAX_FINAL50_ARTIFACT_BYTES);
await expectInvalid(
  manifest,
  {
    ...artifacts,
    evaluatorImplementationBytes: Object.fromEntries(
      Object.keys(artifacts.evaluatorImplementationBytes).map((key) => [
        key,
        atPerFileLimit
      ])
    )
  },
  /aggregate artifact bytes must not exceed 67108864 bytes \(64 MiB\)/
);

const missingReleaseAuthorization = { ...artifacts };
delete missingReleaseAuthorization.releaseAuthorizationBytes;
await expectInvalid(
  manifest,
  missingReleaseAuthorization,
  /signed release-authorization bytes are required/
);

const atLimitAuthorizationBytes = bytes(JSON.stringify(
  "a".repeat(MAX_RELEASE_AUTHORIZATION_BYTES - 2)
));
const overLimitAuthorizationBytes = bytes(JSON.stringify(
  "a".repeat(MAX_RELEASE_AUTHORIZATION_BYTES - 1)
));
const atLimitAuthorizationIssues = releaseAuthorizationIssues(
  fixture,
  atLimitAuthorizationBytes
);
assert.ok(
  atLimitAuthorizationIssues.some(
    ({ path, message }) =>
      path === "releaseAuthorization"
      && /must be an object/.test(message)
  ),
  "an exact 64 KiB artifact must reach canonical structure validation"
);
assert.ok(
  !atLimitAuthorizationIssues.some(({ message }) => /64 KiB/.test(message)),
  "an exact 64 KiB artifact must not be rejected by the size bound"
);
const overLimitAuthorizationIssues = releaseAuthorizationIssues(
  fixture,
  overLimitAuthorizationBytes
);
assert.deepEqual(overLimitAuthorizationIssues, [{
  path: "releaseAuthorizationBytes",
  message:
    `must not exceed ${MAX_RELEASE_AUTHORIZATION_BYTES} bytes (64 KiB)`
}]);
for (const validate of [
  validateFinal50FreezeManifest,
  validateFinal50UnsignedFreezeManifest
]) {
  assert.deepEqual(
    await validate(manifest, {
      ...artifacts,
      releaseAuthorizationBytes: overLimitAuthorizationBytes
    }),
    overLimitAuthorizationIssues,
    "every freeze validator path must reject oversized authorization bytes"
  );
}

const maximumCampaignStatement =
  structuredClone(fixture.releaseAuthorizationStatement);
maximumCampaignStatement.campaignId = "a".repeat(128);
const maximumCampaignAuthorization = verifyFinal50ReleaseAuthorization({
  releaseAuthorizationBytes: signedRegistryReceiptBytes(
    "omega-final-50-release-authorization/v1",
    maximumCampaignStatement,
    fixture.releaseAuthorityPrivateKey
  ),
  releaseAuthorizationAuthoritySpkiBytes:
    artifacts.releaseAuthorizationAuthoritySpkiBytes,
  trustedReleaseAuthorizationAuthorityFingerprintSha256:
    artifacts.trustedReleaseAuthorizationAuthorityFingerprintSha256
});
assert.equal(maximumCampaignAuthorization.statement.campaignId.length, 128);

const oversizedCampaignStatement =
  structuredClone(fixture.releaseAuthorizationStatement);
oversizedCampaignStatement.campaignId = "a".repeat(129);
assert.ok(
  releaseAuthorizationIssues(
    fixture,
    signedRegistryReceiptBytes(
      "omega-final-50-release-authorization/v1",
      oversizedCampaignStatement,
      fixture.releaseAuthorityPrivateKey
    )
  ).some(
    ({ path, message }) =>
      path === "releaseAuthorization.statement.campaignId"
      && /128 characters/.test(message)
  ),
  "a correctly signed 129-character campaignId substitution must fail closed"
);

await expectInvalid(
  manifest,
  mutatedAuthorizationArtifacts(fixture, (statement) => {
    statement.selectorSha256 = hash("selector-from-another-tree");
  }),
  /releaseAuthorization\.statement\.selectorSha256/
);

const dirtySelectorErrors = await validateFinal50FreezeManifest(
  manifest,
  {
    ...artifacts,
    selectorBytes: bytes("dirty-selector-checkout")
  }
);
assert.ok(
  dirtySelectorErrors.some(({ path, message }) =>
    path === "selection.selectorSha256"
    && /artifact digest mismatch/.test(message)
  ),
  "trusted selector root must match the exact selector artifact bytes"
);
assert.ok(
  (await validateFinal50UnsignedFreezeManifest(unsignedManifest, {
    ...artifacts,
    selectorBytes: bytes("unsigned-dirty-selector")
  })).some(({ path }) => path === "selection.selectorSha256"),
  "unsigned validation must enforce the trusted selector root"
);

for (const [authorizationField, bytesField] of [
  ["policySha256", "policyBytes"],
  ["buildArtifactSha256", "buildArtifactBytes"],
  ["modelConfigSha256", "modelConfigBytes"],
  ["compositionSha256", "compositionBytes"],
  ["toolInventorySha256", "toolInventoryBytes"]
]) {
  await expectInvalid(
    manifest,
    mutatedAuthorizationArtifacts(fixture, (statement) => {
      delete statement[authorizationField];
    }),
    /must contain exactly/
  );
  await expectInvalid(
    manifest,
    {
      ...artifacts,
      [bytesField]: bytes(`substituted-${bytesField}`)
    },
    /artifact digest mismatch/
  );
}

const missingTrustedReviewerRoot = { ...artifacts };
delete missingTrustedReviewerRoot.trustedReviewerAuthorizationSha256;
await expectInvalid(
  manifest,
  missingTrustedReviewerRoot,
  /trusted reviewer authorization digest is required/
);

await expectInvalid(
  manifest,
  {
    ...artifacts,
    trustedReviewerAuthorizationSha256: hash("untrusted-reviewer-root")
  },
  /externally trusted reviewer authorization digest/
);

for (const [field, replacement, expected] of [
  ["sourceLockSetSha256", hash("untrusted-source-lock-set"),
    /releaseAuthorization\.statement\.sourceLockSetSha256/],
  ["registryPublicKeyFingerprintSha256", hash("untrusted-registry-key"),
    /releaseAuthorization\.statement\.registryPublicKeyFingerprintSha256/],
  ["registryRootIdentitySha256", hash("untrusted-registry-root"),
    /releaseAuthorization\.statement\.registryRootIdentitySha256/],
  ["releaseGitTree", "3".repeat(40),
    /releaseAuthorization\.statement\.releaseGitTree/],
  ["releaseGitCommit", "3".repeat(40),
    /releaseAuthorization\.statement\.releaseGitCommit/],
  ["campaignId", "another-campaign",
    /releaseAuthorization\.statement\.campaignId/]
]) {
  await expectInvalid(
    manifest,
    mutatedAuthorizationArtifacts(fixture, (statement) => {
      statement[field] = replacement;
    }),
    expected
  );
}

await expectInvalid(
  manifest,
  mutatedAuthorizationArtifacts(fixture, (statement) => {
    delete statement.registryRootIdentitySha256;
  }),
  /must contain exactly|lowercase SHA-256/
);

const forgedAuthorization = JSON.parse(
  artifacts.releaseAuthorizationBytes.toString("utf8")
);
forgedAuthorization.signature = Buffer.alloc(64).toString("base64");
await expectInvalid(
  manifest,
  {
    ...artifacts,
    releaseAuthorizationBytes: canonicalBytes(forgedAuthorization)
  },
  /signature is invalid/
);

const replacementAuthority = generateKeyPairSync("ed25519");
const replacementAuthoritySpki = Buffer.from(
  replacementAuthority.publicKey.export({ format: "der", type: "spki" })
);
const replacementStatement =
  structuredClone(fixture.releaseAuthorizationStatement);
replacementStatement.authorityKeyFingerprintSha256 =
  sha256Hex(replacementAuthoritySpki);
await expectInvalid(
  manifest,
  {
    ...artifacts,
    releaseAuthorizationBytes: signedRegistryReceiptBytes(
      "omega-final-50-release-authorization/v1",
      replacementStatement,
      replacementAuthority.privateKey
    ),
    releaseAuthorizationAuthoritySpkiBytes: replacementAuthoritySpki
  },
  /must match trustedReleaseAuthorizationAuthorityFingerprintSha256/
);

const unknownTopLevel = structuredClone(manifest);
unknownTopLevel.releaseReady = true;
await expectInvalid(unknownTopLevel, artifacts, /must contain exactly/);

const accessorManifest = structuredClone(manifest);
const accessorGitCommit = accessorManifest.release.gitCommit;
Object.defineProperty(accessorManifest.release, "gitCommit", {
  enumerable: true,
  get: () => accessorGitCommit
});
await expectInvalid(
  accessorManifest,
  artifacts,
  /manifest fields must not use accessors/
);

const symbolManifest = structuredClone(manifest);
symbolManifest[Symbol("hidden")] = true;
await expectInvalid(
  symbolManifest,
  artifacts,
  /manifest objects must not contain symbol keys/
);

const detachedManifestInput = structuredClone(manifest);
const detachedArtifactKey = Object.keys(artifacts.promptBytes)[0];
const detachedArtifactInput = {
  ...artifacts,
  promptBytes: Object.fromEntries(
    Object.entries(artifacts.promptBytes).map(([key, value]) => [
      key,
      Buffer.from(value)
    ])
  )
};
const detachedSnapshot =
  await assertAndSnapshotValidFinal50FreezeManifest(
    detachedManifestInput,
    detachedArtifactInput
  );
const detachedTaskId = detachedSnapshot.manifest.tasks[0].taskId;
const detachedPrompt = Buffer.from(
  detachedSnapshot.artifacts.promptBytes[detachedArtifactKey]
);
detachedManifestInput.tasks[0].taskId = "caller-mutated-after-validation";
detachedArtifactInput.promptBytes[detachedArtifactKey].fill(0);
assert.equal(detachedSnapshot.manifest.tasks[0].taskId, detachedTaskId);
assert.deepEqual(
  detachedSnapshot.artifacts.promptBytes[detachedArtifactKey],
  detachedPrompt
);

const duplicateTask = structuredClone(manifest);
duplicateTask.tasks[49].taskId = duplicateTask.tasks[0].taskId;
resign(duplicateTask);
await expectInvalid(duplicateTask, artifacts, /must match the selected candidate/);

const wrongSurface = structuredClone(manifest);
wrongSurface.tasks[0].surface = wrongSurface.tasks[0].surface === "tui"
  ? "web-chat"
  : "tui";
resign(wrongSurface);
await expectInvalid(wrongSurface, artifacts, /deterministic assignment/);

const wrongParity = structuredClone(manifest);
wrongParity.tasks[0].surfaceParity.toolInventorySha256 = hash("other-tools");
resign(wrongParity);
await expectInvalid(wrongParity, artifacts, /must match the frozen release parity profile/);

const selfDeclaredParity = structuredClone(manifest);
selfDeclaredParity.release.parityProfile.profileId = "self-declared-profile";
selfDeclaredParity.tasks.forEach((task) => {
  task.surfaceParity.profileId = "self-declared-profile";
});
resign(selfDeclaredParity);
await expectInvalid(selfDeclaredParity, artifacts, /must equal "alpha-parity-v1"/);

const wrongComposition = structuredClone(manifest);
wrongComposition.tasks[0].surfaceParity.compositionFingerprint = hash("other-composition");
resign(wrongComposition);
await expectInvalid(wrongComposition, artifacts, /must match the frozen release parity profile/);

const postSelectionModelSwap = structuredClone(manifest);
postSelectionModelSwap.release.model.model = "different-model";
resign(postSelectionModelSwap);
await expectInvalid(
  postSelectionModelSwap,
  artifacts,
  /selection precommitment does not recompute/
);

const zeroThreshold = structuredClone(manifest);
zeroThreshold.thresholds.minimumHeadlinePasses = 0;
resign(zeroThreshold);
await expectInvalid(zeroThreshold, artifacts, /must be an integer from 40 through 50/);

const nonFiniteThreshold = structuredClone(manifest);
nonFiniteThreshold.thresholds.minimumPassRatePerSurface = Number.NaN;
resign(nonFiniteThreshold);
await expectInvalid(
  nonFiniteThreshold,
  artifacts,
  /manifest numbers must be finite|must be from 0.75 through 1/
);

const forgedApproval = structuredClone(manifest);
forgedApproval.approvals[0].signatureBase64 = Buffer.alloc(64).toString("base64");
await expectInvalid(forgedApproval, artifacts, /signature verification failed/);

const tamperedApprovalMetadata = structuredClone(manifest);
tamperedApprovalMetadata.approvals[0].signedAt = "2026-07-23T02:00:00.000Z";
await expectInvalid(tamperedApprovalMetadata, artifacts, /signature verification failed/);

const unauthorizedReviewer = structuredClone(manifest);
unauthorizedReviewer.approvals[0] = createApproval(
  {
    ...reviewerKeys[0],
    reviewer: "attacker",
    reviewerKeyId: "attacker-key"
  },
  unauthorizedReviewer.selection.approvalPayloadSha256
);
await expectInvalid(unauthorizedReviewer, artifacts, /not independently authorized/);

const staleBuildArtifact = {
  ...artifacts,
  buildArtifactBytes: bytes("different-build")
};
await expectInvalid(manifest, staleBuildArtifact, /artifact digest mismatch/);

await expectInvalid(
  manifest,
  {
    ...artifacts,
    selectionEntropyBytes: bytes("{}")
  },
  /artifact digest mismatch/
);

const repeatedEntropyArtifact = JSON.parse(
  artifacts.selectionEntropyBytes.toString("utf8")
);
repeatedEntropyArtifact.issuanceSequence = 2;
const repeatedEntropyBytes = canonicalBytes(repeatedEntropyArtifact);
const repeatedEntropyManifest = structuredClone(manifest);
repeatedEntropyManifest.selection.selectionEntropySha256 =
  sha256Hex(repeatedEntropyBytes);
resign(repeatedEntropyManifest);
await expectInvalid(
  repeatedEntropyManifest,
  {
    ...artifacts,
    selectionEntropyBytes: repeatedEntropyBytes
  },
  /first and only entropy issuance/
);

const forgedPublicationReceipt = JSON.parse(
  artifacts.precommitPublicationReceiptBytes.toString("utf8")
);
forgedPublicationReceipt.signature =
  Buffer.alloc(64).toString("base64");
const forgedPublicationReceiptBytes =
  canonicalBytes(forgedPublicationReceipt);
const forgedPublicationManifest = structuredClone(manifest);
forgedPublicationManifest.selection.precommitPublicationReceiptSha256 =
  sha256Hex(forgedPublicationReceiptBytes);
resign(forgedPublicationManifest);
await expectInvalid(
  forgedPublicationManifest,
  {
    ...artifacts,
    precommitPublicationReceiptBytes: forgedPublicationReceiptBytes
  },
  /Ed25519 signature is invalid for the trusted registry key/
);

for (const [name, artifactField, manifestDigestField] of [
  [
    "publication",
    "precommitPublicationReceiptBytes",
    "precommitPublicationReceiptSha256"
  ],
  [
    "issuance",
    "selectionIssuanceReceiptBytes",
    "selectionIssuanceReceiptSha256"
  ]
]) {
  const receipt = JSON.parse(artifacts[artifactField].toString("utf8"));
  receipt.statement.registryRootIdentitySha256 =
    hash(`mismatched-${name}-registry-root`);
  const receiptBytes = signedRegistryReceiptBytes(
    receipt.protocol,
    receipt.statement,
    fixture.registryPrivateKey
  );
  const receiptManifest = structuredClone(manifest);
  receiptManifest.selection[manifestDigestField] = sha256Hex(receiptBytes);
  resign(receiptManifest);
  await expectInvalid(
    receiptManifest,
    { ...artifacts, [artifactField]: receiptBytes },
    /must match the signed registry root identity/
  );
}

const {
  publicKey: substitutedRegistryPublicKey
} = generateKeyPairSync("ed25519");
const substitutedRegistryPublicKeyBytes = Buffer.from(
  substitutedRegistryPublicKey.export({ format: "der", type: "spki" })
);
await expectInvalid(
  manifest,
  {
    ...artifacts,
    registryPublicKeySpkiBytes: substitutedRegistryPublicKeyBytes
  },
  /externally trusted registry key fingerprint/
);

const substitutedPrecommitment = JSON.parse(
  artifacts.precommitmentArtifactBytes.toString("utf8")
);
substitutedPrecommitment.entropyTrustBoundary =
  "signed-precommit-and-single-issuance-registry/v2";
await expectInvalid(
  manifest,
  {
    ...artifacts,
    precommitmentArtifactBytes: canonicalBytes(substitutedPrecommitment)
  },
  /must bind the exact validated precommitment artifact bytes/
);

const substitutedEntropy = JSON.parse(
  artifacts.selectionEntropyBytes.toString("utf8")
);
substitutedEntropy.issuer = "alternate-release-security";
const substitutedEntropyBytes = canonicalBytes(substitutedEntropy);
const substitutedEntropyManifest = structuredClone(manifest);
substitutedEntropyManifest.selection.selectionEntropySha256 =
  sha256Hex(substitutedEntropyBytes);
resign(substitutedEntropyManifest);
await expectInvalid(
  substitutedEntropyManifest,
  {
    ...artifacts,
    selectionEntropyBytes: substitutedEntropyBytes
  },
  /must bind the exact selection entropy artifact/
);

const staleEvaluatorArtifact = {
  ...artifacts,
  evaluatorImplementationBytes: {
    ...artifacts.evaluatorImplementationBytes,
    evaluateTerminalBenchTask: bytes("different-evaluator")
  }
};
await expectInvalid(manifest, staleEvaluatorArtifact, /artifact digest mismatch/);

await expectInvalid(
  manifest,
  {
    ...artifacts,
    promptBytes: {
      ...artifacts.promptBytes,
      [firstArtifactKey]: bytes("different-prompt")
    }
  },
  /artifact digest mismatch/
);
await expectInvalid(
  manifest,
  {
    ...artifacts,
    taskMaterialBytes: {
      ...artifacts.taskMaterialBytes,
      [firstArtifactKey]: bytes("{}")
    }
  },
  /artifact digest mismatch/
);
await expectInvalid(
  manifest,
  {
    ...artifacts,
    taskPayloadBytes: {
      ...artifacts.taskPayloadBytes,
      [firstArtifactKey]: bytes("different-task-payload")
    }
  },
  /artifact digest mismatch/
);
await expectInvalid(
  manifest,
  {
    ...artifacts,
    sourceLockBytes: {
      ...artifacts.sourceLockBytes,
      [firstCandidate.source]: bytes("{}")
    }
  },
  /artifact digest mismatch/
);
await expectInvalid(
  manifest,
  {
    ...artifacts,
    eligibilityExtractorBytes: {
      ...artifacts.eligibilityExtractorBytes,
      [firstCandidate.source]: bytes("different-extractor")
    }
  },
  /artifact digest mismatch/
);

const nonCanonicalCandidates = {
  ...artifacts,
  candidateManifestBytes: bytes(
    `${JSON.stringify(candidateManifest, null, 2)}\n`
  )
};
await expectInvalid(manifest, nonCanonicalCandidates, /JSON artifact must use canonical encoding/);

await expectInvalid(
  manifest,
  {
    ...artifacts,
    candidateManifestBytes: Buffer.from([0xc3, 0x28])
  },
  /JSON artifact is malformed/
);
await expectInvalid(
  manifest,
  {
    ...artifacts,
    candidateManifestBytes: Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      artifacts.candidateManifestBytes
    ])
  },
  /JSON artifact is malformed|canonical encoding/
);

const extraDiversityKey = structuredClone(candidateManifest);
extraDiversityKey.candidates[0].diversityKeys.selectionNonce = "reroll";
const extraDiversityBytes = canonicalBytes(extraDiversityKey);
const extraDiversityManifest = structuredClone(manifest);
extraDiversityManifest.selection.candidateManifestSha256 =
  sha256Hex(extraDiversityBytes);
resign(extraDiversityManifest);
await expectInvalid(
  extraDiversityManifest,
  {
    ...artifacts,
    candidateManifestBytes: extraDiversityBytes
  },
  /must contain exactly/
);

const incompleteCandidatePool = structuredClone(candidateManifest);
const selectedCandidateIds = new Set(manifest.tasks.map((task) => task.taskId));
const removableIndex = incompleteCandidatePool.candidates.findIndex(
  (candidate) => !selectedCandidateIds.has(candidate.taskId)
);
assert.notEqual(removableIndex, -1, "fixture must contain an unselected candidate");
incompleteCandidatePool.candidates.splice(removableIndex, 1);
const incompleteCandidateBytes = canonicalBytes(incompleteCandidatePool);
const incompleteCandidateManifest = structuredClone(manifest);
incompleteCandidateManifest.selection.candidateManifestSha256 =
  sha256Hex(incompleteCandidateBytes);
resign(incompleteCandidateManifest);
await expectInvalid(
  incompleteCandidateManifest,
  {
    ...artifacts,
    candidateManifestBytes: incompleteCandidateBytes
  },
  /exactly the task materials authorized by the source lock/
);

const invalidDiversity = structuredClone(candidateManifest);
for (const candidate of invalidDiversity.candidates.filter(
  (item) => item.source === "webarena"
)) {
  candidate.diversityKeys.site = "one-site";
}
const diversitySelection = selectFinal50Candidates(
  invalidDiversity,
  manifest.selection.derivedSeedSha256
);
assert.ok(
  diversitySelection.errors.some((error) => /at least three sites/.test(error.message)),
  JSON.stringify(diversitySelection.errors)
);

const cherryPicked = structuredClone(manifest);
const selectedSweIds = new Set(cherryPicked.tasks
  .filter((task) => task.source === "swe-bench-verified")
  .map((task) => task.sourceTaskId));
const unselectedSwe = candidateManifest.candidates.find(
  (candidate) => candidate.source === "swe-bench-verified"
    && !selectedSweIds.has(candidate.sourceTaskId)
);
assert.ok(unselectedSwe, "fixture must include one unselected SWE-bench candidate");
const lastSweIndex = cherryPicked.tasks.findLastIndex(
  (task) => task.source === "swe-bench-verified"
);
const selectedEntry = selectFinal50Candidates(
  candidateManifest,
  cherryPicked.selection.derivedSeedSha256
).selected[lastSweIndex];
cherryPicked.tasks[lastSweIndex] = freezeTask(
  unselectedSwe,
  selectedEntry.rank,
  selectedEntry.signature,
  cherryPicked.tasks[lastSweIndex].ordinal,
  cherryPicked.tasks[lastSweIndex].surface,
  cherryPicked.release
);
resign(cherryPicked);
await expectInvalid(cherryPicked, artifacts, /must match the selected candidate/);

const ed448Fixture = await createFixture({
  reviewerKeys: [
    reviewerKey("reviewer-a", "reviewer-a-key", "ed448"),
    reviewerKeys[1]
  ]
});
await expectInvalid(
  ed448Fixture.manifest,
  ed448Fixture.artifacts,
  /public key must be Ed25519/
);

const reversedApprovals = structuredClone(manifest);
reversedApprovals.approvals.reverse();
await expectInvalid(
  reversedApprovals,
  artifacts,
  /canonical reviewer\/key\/fingerprint order/
);

const threeReviewerFixture = await createFixture({
  reviewerKeys: [
    ...reviewerKeys,
    reviewerKey("reviewer-c", "reviewer-c-key")
  ]
});
assert.deepEqual(
  await validateFinal50FreezeManifest(
    threeReviewerFixture.manifest,
    threeReviewerFixture.artifacts
  ),
  [],
  "the canonical envelope must include every reviewer independently authorized"
);
const omittedAuthorizedApproval = structuredClone(threeReviewerFixture.manifest);
omittedAuthorizedApproval.approvals.pop();
await expectInvalid(
  omittedAuthorizedApproval,
  threeReviewerFixture.artifacts,
  /exactly every independently authorized reviewer/
);

console.log("final50 policy and semantic validator checks passed");

async function createFixture(options = {}) {
  const activeReviewerKeys = options.reviewerKeys ?? reviewerKeys;
  const policyBytes = await readLocal("README.md");
  const selectorDependencyClosure = {
    protocol: "omega-final-50-selector-dependency-bundle/v1",
    files: [
      {
        path: "tools/final-50-release-gate/final50-validator.mjs",
        bytes: await readLocal("final50-validator.mjs")
      },
      {
        path: "tools/final-50-selector.mjs",
        bytes: await readFile(
          new URL("../final-50-selector.mjs", here)
        )
      }
    ].map(({ path, bytes: fileBytes }) => ({
      path,
      sha256: independentSha256(fileBytes),
      bytesBase64: fileBytes.toString("base64")
    }))
  };
  const selectorBytes = Buffer.from(
    independentCanonicalJson(selectorDependencyClosure),
    "utf8"
  );
  const buildArtifactBytes = bytes("release-build-artifact-manifest/v1");
  const modelConfigBytes = bytes("frozen-model-config/v1");
  const compositionBytes = bytes("canonical-composition-definition/v1");
  const toolInventoryBytes = bytes("canonical-tool-inventory/v1");
  const evaluatorImplementationBytes = Object.fromEntries(
    FINAL50_SOURCES.map((source) => {
      const implementation = FINAL50_SOURCE_RULES[source].evaluator;
      return [implementation, bytes(`${implementation}/fixture-source/v1`)];
    })
  );
  const officialSourceSnapshotBytes = sourceArtifactMap("official-snapshot");
  const eligibilityExtractorBytes = sourceArtifactMap("eligibility-extractor");
  const readinessSnapshotBytes = sourceArtifactMap("readiness-snapshot");
  const quarantineLedgerBytes = sourceArtifactMap("quarantine-ledger");
  const priorAttemptLedgerBytes = sourceArtifactMap("prior-attempt-ledger");
  const {
    candidates: candidateDrafts,
    taskMaterialBytes,
    taskPayloadBytes,
    promptBytes
  } = candidateRecords(evaluatorImplementationBytes);
  const sourceLockBytes = {};
  const sourceLockSet = {
    protocol: "omega-final-50-source-lock-set/v1",
    sources: FINAL50_SOURCES.map((source) => {
      const sourceLock = {
        protocol: "omega-final-50-source-lock/v1",
        source,
        sourceRevision: `${source}-revision`,
        officialSnapshotSha256:
          sha256Hex(officialSourceSnapshotBytes[source]),
        eligibilityExtractorSha256:
          sha256Hex(eligibilityExtractorBytes[source]),
        readinessSnapshotSha256:
          sha256Hex(readinessSnapshotBytes[source]),
        quarantineLedgerSha256:
          sha256Hex(quarantineLedgerBytes[source]),
        priorAttemptLedgerSha256:
          sha256Hex(priorAttemptLedgerBytes[source]),
        eligibleTaskMaterialSha256: candidateDrafts
          .filter((candidate) => candidate.source === source)
          .map((candidate) => candidate.taskMaterialSha256)
          .sort()
      };
      sourceLockBytes[source] = canonicalBytes(sourceLock);
      return {
        source,
        sourceRevision: sourceLock.sourceRevision,
        sourceLockSha256: sha256Hex(sourceLockBytes[source])
      };
    })
  };
  const sourceLockSetBytes = canonicalBytes(sourceLockSet);
  const reviewerAuthorization = {
    protocol: "omega-final-50-reviewer-authorization/v1",
    reviewers: [...activeReviewerKeys]
      .map((entry) => ({
        reviewer: entry.reviewer,
        reviewerKeyId: entry.reviewerKeyId,
        publicKeySha256: entry.publicKeySha256
      }))
      .sort(
        (left, right) => compareText(left.reviewer, right.reviewer)
          || compareText(left.reviewerKeyId, right.reviewerKeyId)
      )
  };
  const reviewerAuthorizationBytes = canonicalBytes(reviewerAuthorization);
  const candidateManifest = {
    protocol: "omega-final-50-candidate-manifest/v1",
    candidates: candidateDrafts
      .map((candidate) => ({
        ...candidate,
        sourceLockSha256: sourceLockSet.sources.find(
          (entry) => entry.source === candidate.source
        ).sourceLockSha256
      }))
      .sort(
        (left, right) => compareText(left.source, right.source)
          || compareText(left.sourceTaskId, right.sourceTaskId)
          || compareText(
            left.taskMaterialSha256,
            right.taskMaterialSha256
          )
      )
  };
  const candidateManifestBytes = canonicalBytes(candidateManifest);
  const {
    publicKey: registryPublicKey,
    privateKey: registryPrivateKey
  } = generateKeyPairSync("ed25519");
  const registryPublicKeySpkiBytes = Buffer.from(
    registryPublicKey.export({ format: "der", type: "spki" })
  );
  const trustedRegistryPublicKeyFingerprintSha256 =
    sha256Hex(registryPublicKeySpkiBytes);
  const trustedRegistryRootIdentitySha256 =
    hash("trusted-registry-root-identity");
  const campaignId = "alpha-2026-07-23";
  const launcherSha256 = hash("trusted-final-50-launcher");
  const nodeSha256 = sha256Hex(await readFile(process.execPath));
  const {
    publicKey: releaseAuthorityPublicKey,
    privateKey: releaseAuthorityPrivateKey
  } = generateKeyPairSync("ed25519");
  const releaseAuthorizationAuthoritySpkiBytes = Buffer.from(
    releaseAuthorityPublicKey.export({ format: "der", type: "spki" })
  );
  const trustedReleaseAuthorizationAuthorityFingerprintSha256 =
    sha256Hex(releaseAuthorizationAuthoritySpkiBytes);
  const releaseAuthorizationStatement = {
    campaignId,
    launcherSha256,
    nodeSha256,
    releaseGitCommit: "1".repeat(40),
    releaseGitTree: "2".repeat(40),
    selectorSha256: sha256Hex(selectorBytes),
    sourceLockSetSha256: sha256Hex(sourceLockSetBytes),
    registryPublicKeyFingerprintSha256:
      trustedRegistryPublicKeyFingerprintSha256,
    registryRootIdentitySha256:
      trustedRegistryRootIdentitySha256,
    policySha256: sha256Hex(policyBytes),
    buildArtifactSha256: sha256Hex(buildArtifactBytes),
    modelConfigSha256: sha256Hex(modelConfigBytes),
    compositionSha256: sha256Hex(compositionBytes),
    toolInventorySha256: sha256Hex(toolInventoryBytes),
    authorityKeyFingerprintSha256:
      trustedReleaseAuthorizationAuthorityFingerprintSha256,
    authorizedAt: "2026-07-23T00:30:00.000Z"
  };
  const releaseAuthorizationBytes = signedRegistryReceiptBytes(
    "omega-final-50-release-authorization/v1",
    releaseAuthorizationStatement,
    releaseAuthorityPrivateKey
  );
  const artifacts = {
    releaseAuthorizationBytes,
    releaseAuthorizationAuthoritySpkiBytes,
    trustedReleaseAuthorizationAuthorityFingerprintSha256,
    policyBytes,
    selectorBytes,
    registryPublicKeySpkiBytes,
    candidateManifestBytes,
    sourceLockSetBytes,
    sourceLockBytes,
    officialSourceSnapshotBytes,
    eligibilityExtractorBytes,
    readinessSnapshotBytes,
    quarantineLedgerBytes,
    priorAttemptLedgerBytes,
    reviewerAuthorizationBytes,
    trustedReviewerAuthorizationSha256:
      sha256Hex(reviewerAuthorizationBytes),
    buildArtifactBytes,
    modelConfigBytes,
    compositionBytes,
    toolInventoryBytes,
    evaluatorImplementationBytes,
    taskMaterialBytes,
    taskPayloadBytes,
    promptBytes
  };
  const manifest = {
    protocol: "omega-final-50-freeze-manifest/v1",
    frozenAt: "2026-07-23T01:00:00.000Z",
    policy: {
      path: "tools/final-50-release-gate/README.md",
      sha256: sha256Hex(policyBytes)
    },
    release: {
      gitCommit: "1".repeat(40),
      gitTree: "2".repeat(40),
      launcherSha256,
      nodeSha256,
      buildArtifactSha256: sha256Hex(buildArtifactBytes),
      agentCompositionFingerprint: sha256Hex(compositionBytes),
      parityProfile: {
        profileId: "alpha-parity-v1",
        controllerReceiptProtocol: "omega-alpha-parity-receipt/v4",
        toolInventorySha256: sha256Hex(toolInventoryBytes),
        approvalMode: "frozen-policy",
        durabilityBackend: "task-scoped",
        rsiEnabled: false
      },
      model: {
        provider: "openai",
        model: "frozen-model",
        authRoute: "oauth",
        configSha256: sha256Hex(modelConfigBytes)
      }
    },
    selection: {
      campaignId,
      candidateManifestSha256: sha256Hex(candidateManifestBytes),
      sourceLockSetSha256: sha256Hex(sourceLockSetBytes),
      selectorPath: "tools/final-50-selector.mjs",
      selectorSha256: sha256Hex(selectorBytes),
      precommitmentSha256: "0".repeat(64),
      precommitPublicationReceiptSha256: "0".repeat(64),
      selectionEntropySha256: "0".repeat(64),
      selectionIssuanceReceiptSha256: "0".repeat(64),
      registryPublicKeyFingerprintSha256:
        trustedRegistryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        trustedRegistryRootIdentitySha256,
      releaseAuthorizationSha256:
        sha256Hex(releaseAuthorizationBytes),
      releaseAuthorizationAuthorityFingerprintSha256:
        trustedReleaseAuthorizationAuthorityFingerprintSha256,
      entropyHex: hash("independent-release-entropy"),
      seedDerivation: "omega-final-50/v1",
      derivedSeedSha256: "0".repeat(64),
      rankingAlgorithm: "omega-final-50/rank/v1",
      reviewerAuthorizationSha256: sha256Hex(reviewerAuthorizationBytes),
      approvalPayloadSha256: "0".repeat(64)
    },
    limits: {
      tokenCap: null,
      costCapUsd: null,
      turnCap: null,
      providerOperationCap: null,
      terminalOperationCap: null,
      continuationCap: null,
      benchmarkNativeTimeouts: true
    },
    campaign: {
      attemptsPerTask: 1,
      modelFallbackAllowed: false,
      crossTaskMemoryPromotion: false,
      onlineAgentMutation: false,
      freshTaskState: true,
      privateGraderIsolation: true
    },
    sourceTotals: Object.fromEntries(FINAL50_SOURCES.map((source) => [source, 5])),
    surfaceTotals: {
      tui: 17,
      "web-chat": 17,
      "managed-agent": 16
    },
    thresholds: {
      minimumHeadlinePasses: 40,
      minimumPassesPerSource: 3,
      minimumPassRatePerSurface: 0.75,
      maximumIntegrityViolations: 0
    },
    tasks: [],
    approvals: []
  };
  manifest.selection.precommitmentSha256 =
    deriveFinal50Precommitment(manifest);
  const precommitmentArtifact = {
    protocol: "omega-final-50-selector-precommitment/v1",
    releaseInput: {
      campaignId: manifest.selection.campaignId,
      launcherSha256: manifest.release.launcherSha256,
      nodeSha256: manifest.release.nodeSha256,
      releaseGitCommit: manifest.release.gitCommit,
      releaseGitTree: manifest.release.gitTree,
      buildArtifactSha256: manifest.release.buildArtifactSha256,
      agentCompositionFingerprint:
        manifest.release.agentCompositionFingerprint,
      parityProfile: manifest.release.parityProfile,
      model: manifest.release.model,
      policySha256: manifest.policy.sha256,
      thresholds: manifest.thresholds
    },
    selectorPath: manifest.selection.selectorPath,
    selectorSha256: manifest.selection.selectorSha256,
    selectorDependencyClosure,
    sourceLockSetSha256: manifest.selection.sourceLockSetSha256,
    candidateManifestSha256:
      manifest.selection.candidateManifestSha256,
    precommitmentSha256: manifest.selection.precommitmentSha256,
    entropyTrustBoundary:
      "signed-precommit-and-single-issuance-registry/v1",
    registryPublicKeyFingerprintSha256:
      trustedRegistryPublicKeyFingerprintSha256,
    registryRootIdentitySha256:
      trustedRegistryRootIdentitySha256,
    releaseAuthorizationSha256:
      manifest.selection.releaseAuthorizationSha256,
    releaseAuthorizationAuthorityFingerprintSha256:
      manifest.selection.releaseAuthorizationAuthorityFingerprintSha256
  };
  artifacts.precommitmentArtifactBytes =
    canonicalBytes(precommitmentArtifact);
  artifacts.precommitPublicationReceiptBytes = signedRegistryReceiptBytes(
    "omega-final-50-precommit-publication-receipt/v1",
    {
      campaignId: manifest.selection.campaignId,
      precommitmentSha256: manifest.selection.precommitmentSha256,
      precommitmentArtifactSha256:
        sha256Hex(artifacts.precommitmentArtifactBytes),
      publishedAt: "2026-07-23T00:57:00.000Z",
      publisher: "release-registry",
      registryKeyFingerprintSha256:
        trustedRegistryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        trustedRegistryRootIdentitySha256
    },
    registryPrivateKey
  );
  manifest.selection.precommitPublicationReceiptSha256 =
    sha256Hex(artifacts.precommitPublicationReceiptBytes);
  const selectionEntropy = {
    protocol: "omega-final-50-selection-entropy/v2",
    campaignId: manifest.selection.campaignId,
    precommitmentSha256: manifest.selection.precommitmentSha256,
    entropyHex: manifest.selection.entropyHex,
    precommitPublicationReceiptSha256:
      manifest.selection.precommitPublicationReceiptSha256,
    issuanceSequence: 1,
    issuedAt: "2026-07-23T00:58:00.000Z",
    issuer: "release-security"
  };
  artifacts.selectionEntropyBytes = canonicalBytes(selectionEntropy);
  manifest.selection.selectionEntropySha256 =
    sha256Hex(artifacts.selectionEntropyBytes);
  artifacts.selectionIssuanceReceiptBytes = signedRegistryReceiptBytes(
    "omega-final-50-selection-issuance-receipt/v1",
    {
      campaignId: manifest.selection.campaignId,
      precommitmentSha256: manifest.selection.precommitmentSha256,
      precommitPublicationReceiptSha256:
        manifest.selection.precommitPublicationReceiptSha256,
      selectionEntropySha256:
        manifest.selection.selectionEntropySha256,
      issuanceSequence: 1,
      consumedAt: "2026-07-23T00:59:00.000Z",
      registryKeyFingerprintSha256:
        trustedRegistryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        trustedRegistryRootIdentitySha256
    },
    registryPrivateKey
  );
  manifest.selection.selectionIssuanceReceiptSha256 =
    sha256Hex(artifacts.selectionIssuanceReceiptBytes);
  manifest.selection.derivedSeedSha256 = deriveFinal50Seed(manifest);
  const selection = selectFinal50Candidates(
    candidateManifest,
    manifest.selection.derivedSeedSha256
  );
  assert.deepEqual(selection.errors, []);
  manifest.tasks = selection.selected.map((entry, index) => {
    const sourceOffset = index % 5;
    return freezeTask(
      entry.candidate,
      entry.rank,
      entry.signature,
      index + 1,
      final50SurfacePlan(
        entry.candidate.source,
        manifest.selection.derivedSeedSha256
      )[sourceOffset],
      manifest.release
    );
  });
  resign(manifest, activeReviewerKeys);
  return {
    manifest,
    artifacts,
    candidateManifest,
    registryPrivateKey,
    releaseAuthorizationStatement,
    releaseAuthorityPrivateKey
  };
}

function sourceArtifactMap(kind) {
  return Object.fromEntries(
    FINAL50_SOURCES.map((source) => [
      source,
      bytes(`${source}/${kind}/fixture/v1\n`)
    ])
  );
}

function candidateRecords(evaluatorBytes) {
  const candidates = [];
  const taskMaterialBytes = {};
  const taskPayloadBytes = {};
  const promptBytes = {};
  for (const source of FINAL50_SOURCES) {
    const count = source === "swe-bench-verified" ? 6 : 5;
    for (let index = 0; index < count; index += 1) {
      const implementation = FINAL50_SOURCE_RULES[source].evaluator;
      const taskId = `${source}:release:${index + 1}`;
      const sourceTaskId = `${source}-task-${index + 1}`;
      const artifactKey = `${source}\0${sourceTaskId}`;
      const evaluator = {
        kind: "deterministic",
        implementation,
        implementationSha256: sha256Hex(evaluatorBytes[implementation]),
        authority: source === "gaia" || source === "assistantbench"
          ? "faithful-official-port"
          : "official-checker",
        privateMaterialIsolated: true
      };
      const sourceDiversityKeys = {
        jobVariantSignature: `${source}-variant-${index}`,
        ...diversityKeys(source, index)
      };
      promptBytes[artifactKey] = bytes(
        `${source} prompt ${sourceTaskId}\n`
      );
      taskPayloadBytes[artifactKey] = bytes(
        `${source} payload ${sourceTaskId}\n`
      );
      const taskMaterial = {
        protocol: "omega-final-50-task-material/v1",
        taskId,
        sourceTaskId,
        source,
        sourceRevision: `${source}-revision`,
        jobType: FINAL50_SOURCE_RULES[source].jobType,
        promptSha256: sha256Hex(promptBytes[artifactKey]),
        diversityKeys: sourceDiversityKeys,
        evaluator,
        benchmarkTimeoutMs: 3_600_000,
        payloadSha256: sha256Hex(taskPayloadBytes[artifactKey])
      };
      taskMaterialBytes[artifactKey] = canonicalBytes(taskMaterial);
      candidates.push({
        taskId,
        sourceTaskId,
        source,
        jobType: taskMaterial.jobType,
        sourceRevision: taskMaterial.sourceRevision,
        taskMaterialSha256: sha256Hex(taskMaterialBytes[artifactKey]),
        promptSha256: taskMaterial.promptSha256,
        diversityKeys: sourceDiversityKeys,
        evaluator,
        benchmarkTimeoutMs: taskMaterial.benchmarkTimeoutMs
      });
    }
  }
  return {
    candidates,
    taskMaterialBytes,
    taskPayloadBytes,
    promptBytes
  };
}

function freezeTask(candidate, rank, signature, ordinal, surface, release) {
  return {
    ordinal,
    taskId: candidate.taskId,
    sourceTaskId: candidate.sourceTaskId,
    source: candidate.source,
    jobType: candidate.jobType,
    sourceRevision: candidate.sourceRevision,
    sourceLockSha256: candidate.sourceLockSha256,
    taskMaterialSha256: candidate.taskMaterialSha256,
    candidateRankSha256: rank,
    diversityKeys: structuredClone(candidate.diversityKeys),
    jobSignature: signature,
    surface,
    evaluator: structuredClone(candidate.evaluator),
    surfaceParity: {
      profileId: release.parityProfile.profileId,
      controllerReceiptProtocol: release.parityProfile.controllerReceiptProtocol,
      compositionFingerprint: release.agentCompositionFingerprint,
      promptSha256: candidate.promptSha256,
      toolInventorySha256: release.parityProfile.toolInventorySha256,
      sandboxIdentitySha256: hash(`sandbox-${candidate.taskId}`),
      approvalMode: release.parityProfile.approvalMode,
      durabilityBackend: release.parityProfile.durabilityBackend,
      rsiEnabled: false
    },
    benchmarkTimeoutMs: candidate.benchmarkTimeoutMs,
    scoredAttempts: 1
  };
}

function diversityKeys(source, index) {
  switch (source) {
    case "terminal-bench-2.1":
      return { categoryTagSignature: `terminal-category-${index % 4}` };
    case "swe-bench-verified":
      return { repository: `owner/repository-${index}` };
    case "bfcl":
      return {
        category: ["simple", "multiple", "parallel", "irrelevance", "live"][index]
      };
    case "tau2":
      return { evaluationActionSignature: `tau-action-${index}` };
    case "webarena":
      return { site: ["shopping", "shopping", "reddit", "reddit", "gitlab"][index] };
    case "gaia":
      return {
        level: [1, 2, 3, 2, 3][index],
        fileBacked: index === 1 || index === 4
      };
    case "coding-bench":
      return {
        dataset: ["humaneval+", "humaneval+", "mbpp+", "bigcodebench", "bigcodebench"][index]
      };
    case "spider2":
      return { database: `database-${index}` };
    case "assistantbench":
      return { difficulty: index < 3 ? "standard" : "hard" };
    case "toolathlon":
      return {
        taskName: `toolathlon-task-${index}`,
        toolSetSignature: `tool-set-${index % 3}`
      };
    default:
      throw new Error(`Unhandled source ${source}`);
  }
}

function reviewerKey(reviewer, reviewerKeyId, algorithm = "ed25519") {
  const { publicKey, privateKey } = generateKeyPairSync(algorithm);
  const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
  return {
    reviewer,
    reviewerKeyId,
    publicKeyDer,
    publicKeySha256: sha256Hex(publicKeyDer),
    privateKey
  };
}

function resign(target, activeReviewerKeys = reviewerKeys) {
  target.approvals = [];
  target.selection.approvalPayloadSha256 =
    deriveFinal50ApprovalPayloadSha256(target);
  target.approvals = activeReviewerKeys.map((entry) =>
    createApproval(entry, target.selection.approvalPayloadSha256)
  );
}

function createApproval(entry, digest) {
  const approval = {
    reviewer: entry.reviewer,
    reviewerKeyId: entry.reviewerKeyId,
    signatureAlgorithm: "ed25519",
    publicKeySpkiDerBase64: entry.publicKeyDer.toString("base64"),
    publicKeySha256: entry.publicKeySha256,
    approvalPayloadSha256: digest,
    signatureBase64: "",
    signedAt: "2026-07-23T01:01:00.000Z"
  };
  approval.signatureBase64 = sign(
    null,
    final50ApprovalMessage(approval),
    entry.privateKey
  ).toString("base64");
  return approval;
}

function signedRegistryReceiptBytes(protocol, statement, privateKey) {
  const signingBytes = Buffer.from(
    independentCanonicalJson({ protocol, statement }),
    "utf8"
  );
  const signature = sign(null, signingBytes, privateKey);
  return Buffer.from(independentCanonicalJson({
    protocol,
    statement,
    signature: signature.toString("base64")
  }), "utf8");
}

function mutatedAuthorizationArtifacts(fixture, mutateStatement) {
  const statement = structuredClone(fixture.releaseAuthorizationStatement);
  mutateStatement(statement);
  return {
    ...fixture.artifacts,
    releaseAuthorizationBytes: signedRegistryReceiptBytes(
      "omega-final-50-release-authorization/v1",
      statement,
      fixture.releaseAuthorityPrivateKey
    )
  };
}

async function expectInvalid(target, suppliedArtifacts, expected) {
  const errors = await validateFinal50FreezeManifest(target, suppliedArtifacts);
  assert.ok(
    errors.some((error) => expected.test(error.message)),
    `expected ${expected}, got ${JSON.stringify(errors, null, 2)}`
  );
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function independentCanonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(independentCanonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort(compareText)
      .map((key) =>
        `${JSON.stringify(key)}:${independentCanonicalJson(value[key])}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new TypeError("test fixture contains a non-JSON value");
  }
  return encoded;
}

function validateSchemaFixture(rootSchema, value) {
  const issues = [];
  validateSchemaVocabulary(rootSchema, "$", issues);
  visit(rootSchema, value, "$", issues);
  return issues;

  function visit(candidateSchema, candidateValue, path, targetIssues) {
    if (candidateSchema === true) return;
    if (candidateSchema === false) {
      targetIssues.push({ path, message: "boolean schema rejects the value" });
      return;
    }
    if (candidateSchema === null
      || typeof candidateSchema !== "object"
      || Array.isArray(candidateSchema)) {
      targetIssues.push({ path, message: "schema node must be an object" });
      return;
    }

    if (candidateSchema.$ref !== undefined) {
      const resolved = resolveLocalRef(candidateSchema.$ref);
      if (resolved === undefined) {
        targetIssues.push({
          path,
          message: `unresolved local $ref ${candidateSchema.$ref}`
        });
      } else {
        visit(resolved, candidateValue, path, targetIssues);
      }
    }

    if (Array.isArray(candidateSchema.anyOf)) {
      const accepted = candidateSchema.anyOf.some((branch) => {
        const branchIssues = [];
        visit(branch, candidateValue, path, branchIssues);
        return branchIssues.length === 0;
      });
      if (!accepted) {
        targetIssues.push({ path, message: "must satisfy at least one anyOf branch" });
      }
    }

    if (candidateSchema.type !== undefined
      && !matchesSchemaType(candidateSchema.type, candidateValue)) {
      targetIssues.push({
        path,
        message: `must have type ${candidateSchema.type}`
      });
      return;
    }

    if (Object.hasOwn(candidateSchema, "const")
      && !sameJsonValue(candidateValue, candidateSchema.const)) {
      targetIssues.push({ path, message: "must equal const" });
    }
    if (Array.isArray(candidateSchema.enum)
      && !candidateSchema.enum.some((entry) =>
        sameJsonValue(candidateValue, entry))) {
      targetIssues.push({ path, message: "must equal one enum value" });
    }

    if (typeof candidateValue === "string") {
      if (Number.isInteger(candidateSchema.minLength)
        && [...candidateValue].length < candidateSchema.minLength) {
        targetIssues.push({
          path,
          message: `must have minLength ${candidateSchema.minLength}`
        });
      }
      if (Number.isInteger(candidateSchema.maxLength)
        && [...candidateValue].length > candidateSchema.maxLength) {
        targetIssues.push({
          path,
          message: `must have maxLength ${candidateSchema.maxLength}`
        });
      }
      if (typeof candidateSchema.pattern === "string"
        && !new RegExp(candidateSchema.pattern, "u").test(candidateValue)) {
        targetIssues.push({
          path,
          message: `must match pattern ${candidateSchema.pattern}`
        });
      }
      if (candidateSchema.format === "date-time"
        && (!Number.isFinite(Date.parse(candidateValue))
          || new Date(candidateValue).toISOString() !== candidateValue)) {
        targetIssues.push({ path, message: "must be a canonical date-time" });
      }
    }

    if (typeof candidateValue === "number" && Number.isFinite(candidateValue)) {
      if (typeof candidateSchema.minimum === "number"
        && candidateValue < candidateSchema.minimum) {
        targetIssues.push({
          path,
          message: `must be at least ${candidateSchema.minimum}`
        });
      }
      if (typeof candidateSchema.maximum === "number"
        && candidateValue > candidateSchema.maximum) {
        targetIssues.push({
          path,
          message: `must be at most ${candidateSchema.maximum}`
        });
      }
    }

    if (Array.isArray(candidateValue)) {
      if (Number.isInteger(candidateSchema.minItems)
        && candidateValue.length < candidateSchema.minItems) {
        targetIssues.push({
          path,
          message: `must contain at least ${candidateSchema.minItems} items`
        });
      }
      if (Number.isInteger(candidateSchema.maxItems)
        && candidateValue.length > candidateSchema.maxItems) {
        targetIssues.push({
          path,
          message: `must contain at most ${candidateSchema.maxItems} items`
        });
      }
      if (candidateSchema.uniqueItems === true) {
        const identities = candidateValue.map(independentCanonicalJson);
        if (new Set(identities).size !== identities.length) {
          targetIssues.push({ path, message: "items must be unique" });
        }
      }
      if (candidateSchema.items !== undefined) {
        candidateValue.forEach((item, index) => {
          visit(
            candidateSchema.items,
            item,
            `${path}[${index}]`,
            targetIssues
          );
        });
      }
    }

    if (isSchemaObjectValue(candidateValue)) {
      const properties = isSchemaObjectValue(candidateSchema.properties)
        ? candidateSchema.properties
        : {};
      if (Array.isArray(candidateSchema.required)) {
        for (const required of candidateSchema.required) {
          if (!Object.hasOwn(candidateValue, required)) {
            targetIssues.push({
              path: `${path}.${required}`,
              message: "required property is missing"
            });
          }
        }
      }
      if (Number.isInteger(candidateSchema.minProperties)
        && Object.keys(candidateValue).length < candidateSchema.minProperties) {
        targetIssues.push({
          path,
          message:
            `must contain at least ${candidateSchema.minProperties} properties`
        });
      }
      for (const [key, propertyValue] of Object.entries(candidateValue)) {
        if (Object.hasOwn(properties, key)) {
          visit(properties[key], propertyValue, `${path}.${key}`, targetIssues);
          continue;
        }
        if (candidateSchema.additionalProperties === false) {
          targetIssues.push({
            path: `${path}.${key}`,
            message: "additional property is forbidden"
          });
        } else if (isSchemaObjectValue(candidateSchema.additionalProperties)
          || typeof candidateSchema.additionalProperties === "boolean") {
          visit(
            candidateSchema.additionalProperties,
            propertyValue,
            `${path}.${key}`,
            targetIssues
          );
        }
      }
    }
  }

  function resolveLocalRef(reference) {
    if (typeof reference !== "string" || !reference.startsWith("#/")) {
      return undefined;
    }
    let current = rootSchema;
    for (const encoded of reference.slice(2).split("/")) {
      const token = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!isSchemaObjectValue(current) || !Object.hasOwn(current, token)) {
        return undefined;
      }
      current = current[token];
    }
    return current;
  }
}

function validateSchemaVocabulary(schemaNode, path, targetIssues) {
  if (schemaNode === true || schemaNode === false) return;
  if (!isSchemaObjectValue(schemaNode)) {
    targetIssues.push({ path, message: "schema node must be an object" });
    return;
  }
  const allowedKeywords = new Set([
    "$schema",
    "$id",
    "$ref",
    "$defs",
    "title",
    "description",
    "type",
    "additionalProperties",
    "required",
    "properties",
    "const",
    "enum",
    "anyOf",
    "minLength",
    "maxLength",
    "pattern",
    "format",
    "minimum",
    "maximum",
    "minItems",
    "maxItems",
    "uniqueItems",
    "items",
    "minProperties"
  ]);
  for (const keyword of Object.keys(schemaNode)) {
    if (!allowedKeywords.has(keyword)) {
      targetIssues.push({
        path,
        message: `unsupported schema keyword ${keyword}`
      });
    }
  }
  if (isSchemaObjectValue(schemaNode.$defs)) {
    for (const [name, nested] of Object.entries(schemaNode.$defs)) {
      validateSchemaVocabulary(nested, `${path}.$defs.${name}`, targetIssues);
    }
  }
  if (isSchemaObjectValue(schemaNode.properties)) {
    for (const [name, nested] of Object.entries(schemaNode.properties)) {
      validateSchemaVocabulary(nested, `${path}.properties.${name}`, targetIssues);
    }
  }
  if (Array.isArray(schemaNode.anyOf)) {
    schemaNode.anyOf.forEach((nested, index) => {
      validateSchemaVocabulary(nested, `${path}.anyOf[${index}]`, targetIssues);
    });
  }
  if (schemaNode.items !== undefined) {
    validateSchemaVocabulary(schemaNode.items, `${path}.items`, targetIssues);
  }
  if (isSchemaObjectValue(schemaNode.additionalProperties)) {
    validateSchemaVocabulary(
      schemaNode.additionalProperties,
      `${path}.additionalProperties`,
      targetIssues
    );
  }
}

function matchesSchemaType(type, value) {
  switch (type) {
    case "null":
      return value === null;
    case "object":
      return isSchemaObjectValue(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    default:
      return false;
  }
}

function sameJsonValue(left, right) {
  return independentCanonicalJson(left) === independentCanonicalJson(right);
}

function isSchemaObjectValue(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function releaseAuthorizationIssues(fixtureValue, authorizationBytes) {
  try {
    verifyFinal50ReleaseAuthorization({
      releaseAuthorizationBytes: authorizationBytes,
      releaseAuthorizationAuthoritySpkiBytes:
        fixtureValue.artifacts.releaseAuthorizationAuthoritySpkiBytes,
      trustedReleaseAuthorizationAuthorityFingerprintSha256:
        fixtureValue.artifacts
          .trustedReleaseAuthorizationAuthorityFingerprintSha256
    });
    return [];
  } catch (error) {
    assert.ok(
      Array.isArray(error?.issues),
      "authorization verification must return structured issues"
    );
    return error.issues;
  }
}

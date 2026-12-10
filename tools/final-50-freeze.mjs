import { TextDecoder } from "node:util";
import {
  FINAL50_SOURCES,
  FINAL50_SOURCE_RULES,
  canonicalizeFinal50Json,
  deriveFinal50ApprovalPayloadSha256,
  final50ApprovalMessage,
  final50ApprovalPayload,
  final50ApprovalSigningEnvelope,
  sha256Hex,
  validateFinal50FreezeManifest,
  validateFinal50UnsignedFreezeManifest
} from "./final-50-release-gate/final50-validator.mjs";

const SHA256 = /^[0-9a-f]{64}$/;
const GIT_OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const POLICY_PATH =
  "tools/final-50-release-gate/README.md";
const SURFACE_TOTALS = Object.freeze({
  tui: 17,
  "web-chat": 17,
  "managed-agent": 16
});
const PREPARE_INPUT_KEYS = Object.freeze([
  "frozenAt",
  "policy",
  "release",
  "selectorFragment",
  "limits",
  "campaign",
  "thresholds",
  "taskSurfaceParity",
  "reviewerAuthorizationSha256",
  "artifacts"
]);
const PREPARED_KEYS = Object.freeze([
  "unsignedManifest",
  "approvalPayload",
  "approvalPayloadBytes",
  "approvalPayloadSha256",
  "artifactEnvelopeSha256"
]);
const ATTACH_INPUT_KEYS = Object.freeze([
  "prepared",
  "approvals",
  "artifacts"
]);
const RELEASE_KEYS = Object.freeze([
  "gitCommit",
  "gitTree",
  "launcherSha256",
  "nodeSha256",
  "buildArtifactSha256",
  "agentCompositionFingerprint",
  "parityProfile",
  "model"
]);
const PARITY_PROFILE_KEYS = Object.freeze([
  "profileId",
  "controllerReceiptProtocol",
  "toolInventorySha256",
  "approvalMode",
  "durabilityBackend",
  "rsiEnabled"
]);
const MODEL_KEYS = Object.freeze([
  "provider",
  "model",
  "authRoute",
  "configSha256"
]);
const SELECTOR_FRAGMENT_KEYS = Object.freeze([
  "selection",
  "sourceTotals",
  "surfaceTotals",
  "tasks"
]);
const SELECTOR_SELECTION_KEYS = Object.freeze([
  "campaignId",
  "candidateManifestSha256",
  "sourceLockSetSha256",
  "selectorPath",
  "selectorSha256",
  "precommitmentSha256",
  "precommitPublicationReceiptSha256",
  "selectionEntropySha256",
  "selectionIssuanceReceiptSha256",
  "registryPublicKeyFingerprintSha256",
  "registryRootIdentitySha256",
  "releaseAuthorizationSha256",
  "releaseAuthorizationAuthorityFingerprintSha256",
  "entropyHex",
  "seedDerivation",
  "derivedSeedSha256",
  "rankingAlgorithm"
]);
const SELECTED_TASK_KEYS = Object.freeze([
  "ordinal",
  "taskId",
  "sourceTaskId",
  "source",
  "jobType",
  "sourceRevision",
  "sourceLockSha256",
  "taskMaterialSha256",
  "candidateRankSha256",
  "diversityKeys",
  "jobSignature",
  "surface",
  "evaluator",
  "benchmarkTimeoutMs",
  "scoredAttempts"
]);
const SURFACE_INPUT_KEYS = Object.freeze([
  "ordinal",
  "taskId",
  "sourceTaskId",
  "source",
  "surface",
  "surfaceParity"
]);
const SURFACE_PARITY_KEYS = Object.freeze([
  "profileId",
  "controllerReceiptProtocol",
  "compositionFingerprint",
  "promptSha256",
  "toolInventorySha256",
  "sandboxIdentitySha256",
  "approvalMode",
  "durabilityBackend",
  "rsiEnabled"
]);
const EVALUATOR_KEYS = Object.freeze([
  "kind",
  "implementation",
  "implementationSha256",
  "authority",
  "privateMaterialIsolated"
]);
const LIMIT_KEYS = Object.freeze([
  "tokenCap",
  "costCapUsd",
  "turnCap",
  "providerOperationCap",
  "terminalOperationCap",
  "continuationCap",
  "benchmarkNativeTimeouts"
]);
const CAMPAIGN_KEYS = Object.freeze([
  "attemptsPerTask",
  "modelFallbackAllowed",
  "crossTaskMemoryPromotion",
  "onlineAgentMutation",
  "freshTaskState",
  "privateGraderIsolation"
]);
const THRESHOLD_KEYS = Object.freeze([
  "minimumHeadlinePasses",
  "minimumPassesPerSource",
  "minimumPassRatePerSurface",
  "maximumIntegrityViolations"
]);
const APPROVAL_KEYS = Object.freeze([
  "reviewer",
  "reviewerKeyId",
  "signatureAlgorithm",
  "publicKeySpkiDerBase64",
  "publicKeySha256",
  "approvalPayloadSha256",
  "signatureBase64",
  "signedAt"
]);
const APPROVAL_ENVELOPE_KEYS = Object.freeze([
  "reviewer",
  "reviewerKeyId",
  "publicKeySha256",
  "signedAt",
  "approvalPayloadSha256"
]);
const ARTIFACT_KEYS = Object.freeze([
  "releaseAuthorizationBytes",
  "releaseAuthorizationAuthoritySpkiBytes",
  "trustedReleaseAuthorizationAuthorityFingerprintSha256",
  "policyBytes",
  "selectorBytes",
  "candidateManifestBytes",
  "sourceLockSetBytes",
  "sourceLockBytes",
  "officialSourceSnapshotBytes",
  "eligibilityExtractorBytes",
  "readinessSnapshotBytes",
  "quarantineLedgerBytes",
  "priorAttemptLedgerBytes",
  "precommitmentArtifactBytes",
  "precommitPublicationReceiptBytes",
  "selectionEntropyBytes",
  "selectionIssuanceReceiptBytes",
  "registryPublicKeySpkiBytes",
  "reviewerAuthorizationBytes",
  "trustedReviewerAuthorizationSha256",
  "buildArtifactBytes",
  "modelConfigBytes",
  "compositionBytes",
  "toolInventoryBytes",
  "evaluatorImplementationBytes",
  "taskMaterialBytes",
  "taskPayloadBytes",
  "promptBytes"
]);
const SOURCE_ARTIFACT_MAP_KEYS = Object.freeze([
  "sourceLockBytes",
  "officialSourceSnapshotBytes",
  "eligibilityExtractorBytes",
  "readinessSnapshotBytes",
  "quarantineLedgerBytes",
  "priorAttemptLedgerBytes"
]);
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "buffer"
).get;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteLength"
).get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteOffset"
).get;
const SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER =
  typeof SharedArrayBuffer === "undefined"
    ? undefined
    : Object.getOwnPropertyDescriptor(
      SharedArrayBuffer.prototype,
      "byteLength"
    ).get;

export class Final50FreezeAssemblerError extends TypeError {
  constructor(issues) {
    const stable = issues.map(({ path, message }) => ({ path, message }));
    super(`Final-50 freeze assembly failed:\n${stable
      .map(({ path, message }) => `- ${path}: ${message}`)
      .join("\n")}`);
    this.name = "Final50FreezeAssemblerError";
    this.issues = stable;
  }
}

export async function prepareFinal50UnsignedApprovalPayload(input) {
  const issues = [];
  const snapshot = snapshotInput(input, "$", issues);
  exactKeys(snapshot, PREPARE_INPUT_KEYS, "$", issues);
  if (!isRecord(snapshot)) fail(issues);

  const artifacts = snapshot.artifacts;
  validateFrozenFields(snapshot, issues);
  validateSelectorFragment(snapshot.selectorFragment, issues);
  validateSurfaceInputs(
    snapshot.taskSurfaceParity,
    snapshot.selectorFragment?.tasks,
    snapshot.release,
    issues
  );
  assertSha(
    snapshot.reviewerAuthorizationSha256,
    "reviewerAuthorizationSha256",
    issues
  );
  validateArtifactEnvelope(artifacts, issues);
  if (isRecord(artifacts)
    && artifacts.trustedReviewerAuthorizationSha256
      !== snapshot.reviewerAuthorizationSha256) {
    add(
      issues,
      "artifacts.trustedReviewerAuthorizationSha256",
      "must match the externally pinned reviewer authorization digest"
    );
  }
  fail(issues);

  const selectedTasks = snapshot.selectorFragment.tasks;
  const tasks = selectedTasks.map((task, index) => ({
    ...structuredClone(task),
    surfaceParity: structuredClone(
      snapshot.taskSurfaceParity[index].surfaceParity
    )
  }));
  const unsignedManifest = {
    protocol: "omega-final-50-freeze-manifest/v1",
    frozenAt: snapshot.frozenAt,
    policy: structuredClone(snapshot.policy),
    release: structuredClone(snapshot.release),
    selection: {
      ...structuredClone(snapshot.selectorFragment.selection),
      reviewerAuthorizationSha256:
        snapshot.reviewerAuthorizationSha256,
      approvalPayloadSha256: "0".repeat(64)
    },
    limits: structuredClone(snapshot.limits),
    campaign: structuredClone(snapshot.campaign),
    sourceTotals: structuredClone(snapshot.selectorFragment.sourceTotals),
    surfaceTotals: structuredClone(snapshot.selectorFragment.surfaceTotals),
    thresholds: structuredClone(snapshot.thresholds),
    tasks,
    approvals: []
  };

  const approvalPayloadSha256 =
    deriveFinal50ApprovalPayloadSha256(unsignedManifest);
  unsignedManifest.selection.approvalPayloadSha256 =
    approvalPayloadSha256;
  const approvalPayload = final50ApprovalPayload(unsignedManifest);
  const approvalPayloadBytes = canonicalBytes(approvalPayload);
  if (sha256Hex(approvalPayloadBytes) !== approvalPayloadSha256) {
    add(
      issues,
      "approvalPayloadSha256",
      "does not match the canonical normative approval payload"
    );
  }
  fail(issues);

  const validationErrors =
    await validateFinal50UnsignedFreezeManifest(
      unsignedManifest,
      artifacts
    );
  if (validationErrors.length > 0) {
    throw new Final50FreezeAssemblerError(validationErrors);
  }
  const artifactEnvelopeSha256 =
    deriveArtifactEnvelopeSha256(artifacts);

  return {
    unsignedManifest,
    approvalPayload,
    approvalPayloadBytes,
    approvalPayloadSha256,
    artifactEnvelopeSha256
  };
}

export async function attachFinal50SignedApprovals(input) {
  const issues = [];
  const snapshot = snapshotInput(input, "$", issues);
  exactKeys(snapshot, ATTACH_INPUT_KEYS, "$", issues);
  if (!isRecord(snapshot)) fail(issues);

  const artifacts = snapshot.artifacts;
  validatePrepared(snapshot.prepared, issues);
  validateApprovals(
    snapshot.approvals,
    snapshot.prepared?.approvalPayloadSha256,
    issues
  );
  validateArtifactEnvelope(artifacts, issues);
  if (isRecord(snapshot.prepared?.unsignedManifest)
    && isRecord(artifacts)) {
    if (artifacts.trustedReviewerAuthorizationSha256
      !== snapshot.prepared.unsignedManifest.selection
        ?.reviewerAuthorizationSha256) {
      add(
        issues,
        "artifacts.trustedReviewerAuthorizationSha256",
        "must match the externally pinned digest assembled into selection"
      );
    }
  }
  if (issues.length === 0
    && isRecord(artifacts)
    && snapshot.prepared?.artifactEnvelopeSha256
      !== deriveArtifactEnvelopeSha256(artifacts)) {
    add(
      issues,
      "artifacts",
      "must exactly match the verifier artifact envelope validated before signing"
    );
  }
  fail(issues);

  const manifest = structuredClone(snapshot.prepared.unsignedManifest);
  const approvalPayloadSha256 =
    snapshot.prepared.approvalPayloadSha256;
  manifest.approvals = canonicalApprovals(snapshot.approvals);
  const validationErrors = await validateFinal50FreezeManifest(
    manifest,
    artifacts
  );
  if (validationErrors.length > 0) {
    throw new Final50FreezeAssemblerError(validationErrors);
  }

  return {
    manifest,
    manifestBytes: canonicalBytes(manifest),
    approvalPayloadSha256
  };
}

function validateFrozenFields(input, issues) {
  assertCanonicalIsoDate(input.frozenAt, "frozenAt", issues);
  exactKeys(input.policy, ["path", "sha256"], "policy", issues);
  if (input.policy?.path !== POLICY_PATH) {
    add(issues, "policy.path", `must be ${POLICY_PATH}`);
  }
  assertSha(input.policy?.sha256, "policy.sha256", issues);

  exactKeys(input.release, RELEASE_KEYS, "release", issues);
  for (const field of ["gitCommit", "gitTree"]) {
    if (!GIT_OBJECT_ID.test(input.release?.[field] ?? "")) {
      add(issues, `release.${field}`, "must be a Git object id");
    }
  }
  for (const field of [
    "launcherSha256",
    "nodeSha256",
    "buildArtifactSha256",
    "agentCompositionFingerprint"
  ]) {
    assertSha(input.release?.[field], `release.${field}`, issues);
  }
  exactKeys(
    input.release?.parityProfile,
    PARITY_PROFILE_KEYS,
    "release.parityProfile",
    issues
  );
  const expectedParity = {
    profileId: "alpha-parity-v1",
    controllerReceiptProtocol: "omega-alpha-parity-receipt/v4",
    approvalMode: "frozen-policy",
    durabilityBackend: "task-scoped",
    rsiEnabled: false
  };
  for (const [field, expected] of Object.entries(expectedParity)) {
    if (input.release?.parityProfile?.[field] !== expected) {
      add(
        issues,
        `release.parityProfile.${field}`,
        `must equal ${JSON.stringify(expected)}`
      );
    }
  }
  assertSha(
    input.release?.parityProfile?.toolInventorySha256,
    "release.parityProfile.toolInventorySha256",
    issues
  );
  exactKeys(input.release?.model, MODEL_KEYS, "release.model", issues);
  for (const field of ["provider", "model", "authRoute"]) {
    assertNonEmptyString(
      input.release?.model?.[field],
      `release.model.${field}`,
      issues
    );
  }
  assertSha(
    input.release?.model?.configSha256,
    "release.model.configSha256",
    issues
  );

  exactKeys(input.limits, LIMIT_KEYS, "limits", issues);
  for (const field of LIMIT_KEYS.slice(0, 6)) {
    if (input.limits?.[field] !== null) {
      add(issues, `limits.${field}`, "must be null");
    }
  }
  if (input.limits?.benchmarkNativeTimeouts !== true) {
    add(issues, "limits.benchmarkNativeTimeouts", "must be true");
  }

  exactKeys(input.campaign, CAMPAIGN_KEYS, "campaign", issues);
  const expectedCampaign = {
    attemptsPerTask: 1,
    modelFallbackAllowed: false,
    crossTaskMemoryPromotion: false,
    onlineAgentMutation: false,
    freshTaskState: true,
    privateGraderIsolation: true
  };
  for (const [field, expected] of Object.entries(expectedCampaign)) {
    if (input.campaign?.[field] !== expected) {
      add(
        issues,
        `campaign.${field}`,
        `must equal ${JSON.stringify(expected)}`
      );
    }
  }

  exactKeys(input.thresholds, THRESHOLD_KEYS, "thresholds", issues);
  integerInRange(
    input.thresholds?.minimumHeadlinePasses,
    40,
    50,
    "thresholds.minimumHeadlinePasses",
    issues
  );
  integerInRange(
    input.thresholds?.minimumPassesPerSource,
    3,
    5,
    "thresholds.minimumPassesPerSource",
    issues
  );
  if (!Number.isFinite(input.thresholds?.minimumPassRatePerSurface)
    || input.thresholds.minimumPassRatePerSurface < 0.75
    || input.thresholds.minimumPassRatePerSurface > 1) {
    add(
      issues,
      "thresholds.minimumPassRatePerSurface",
      "must be a number from 0.75 through 1"
    );
  }
  if (input.thresholds?.maximumIntegrityViolations !== 0) {
    add(
      issues,
      "thresholds.maximumIntegrityViolations",
      "must be zero"
    );
  }
}

function validateSelectorFragment(fragment, issues) {
  exactKeys(fragment, SELECTOR_FRAGMENT_KEYS, "selectorFragment", issues);
  exactKeys(
    fragment?.selection,
    SELECTOR_SELECTION_KEYS,
    "selectorFragment.selection",
    issues
  );
  for (const field of [
    "candidateManifestSha256",
    "sourceLockSetSha256",
    "selectorSha256",
    "precommitmentSha256",
    "precommitPublicationReceiptSha256",
    "selectionEntropySha256",
    "selectionIssuanceReceiptSha256",
    "registryPublicKeyFingerprintSha256",
    "registryRootIdentitySha256",
    "releaseAuthorizationSha256",
    "releaseAuthorizationAuthorityFingerprintSha256",
    "entropyHex",
    "derivedSeedSha256"
  ]) {
    assertSha(
      fragment?.selection?.[field],
      `selectorFragment.selection.${field}`,
      issues
    );
  }
  for (const field of ["campaignId", "selectorPath"]) {
    assertNonEmptyString(
      fragment?.selection?.[field],
      `selectorFragment.selection.${field}`,
      issues
    );
  }
  if (fragment?.selection?.seedDerivation !== "omega-final-50/v1") {
    add(
      issues,
      "selectorFragment.selection.seedDerivation",
      "must be omega-final-50/v1"
    );
  }
  if (fragment?.selection?.rankingAlgorithm
    !== "omega-final-50/rank/v1") {
    add(
      issues,
      "selectorFragment.selection.rankingAlgorithm",
      "must be omega-final-50/rank/v1"
    );
  }
  exactKeys(
    fragment?.sourceTotals,
    FINAL50_SOURCES,
    "selectorFragment.sourceTotals",
    issues
  );
  for (const source of FINAL50_SOURCES) {
    if (fragment?.sourceTotals?.[source] !== 5) {
      add(
        issues,
        `selectorFragment.sourceTotals.${source}`,
        "must be five"
      );
    }
  }
  exactKeys(
    fragment?.surfaceTotals,
    Object.keys(SURFACE_TOTALS),
    "selectorFragment.surfaceTotals",
    issues
  );
  for (const [surface, total] of Object.entries(SURFACE_TOTALS)) {
    if (fragment?.surfaceTotals?.[surface] !== total) {
      add(
        issues,
        `selectorFragment.surfaceTotals.${surface}`,
        `must be ${total}`
      );
    }
  }
  if (!Array.isArray(fragment?.tasks)
    || fragment.tasks.length !== 50) {
    add(
      issues,
      "selectorFragment.tasks",
      "must contain exactly 50 selected tasks"
    );
    return;
  }
  fragment.tasks.forEach((task, index) => {
    const path = `selectorFragment.tasks[${index}]`;
    exactKeys(task, SELECTED_TASK_KEYS, path, issues);
    if (!isRecord(task)) return;
    if (task.ordinal !== index + 1) {
      add(issues, `${path}.ordinal`, "must match selector order");
    }
    const expectedSource = FINAL50_SOURCES[Math.floor(index / 5)];
    if (task.source !== expectedSource) {
      add(
        issues,
        `${path}.source`,
        `must be ${expectedSource} in fixed portfolio order`
      );
    }
    for (const field of [
      "taskId",
      "sourceTaskId",
      "sourceRevision",
      "surface"
    ]) {
      assertNonEmptyString(task[field], `${path}.${field}`, issues);
    }
    for (const field of [
      "sourceLockSha256",
      "taskMaterialSha256",
      "candidateRankSha256",
      "jobSignature"
    ]) {
      assertSha(task[field], `${path}.${field}`, issues);
    }
    if (task.jobType !== FINAL50_SOURCE_RULES[task.source]?.jobType) {
      add(
        issues,
        `${path}.jobType`,
        "must match the fixed source rule"
      );
    }
    if (!isRecord(task.diversityKeys)
      || Object.keys(task.diversityKeys).length === 0) {
      add(issues, `${path}.diversityKeys`, "must be a non-empty object");
    }
    validateEvaluator(task.evaluator, `${path}.evaluator`, issues);
    if (!Number.isInteger(task.benchmarkTimeoutMs)
      || task.benchmarkTimeoutMs < 1) {
      add(
        issues,
        `${path}.benchmarkTimeoutMs`,
        "must be a positive integer"
      );
    }
    if (task.scoredAttempts !== 1) {
      add(issues, `${path}.scoredAttempts`, "must be one");
    }
  });
}

function validateSurfaceInputs(values, selectedTasks, release, issues) {
  if (!Array.isArray(values) || values.length !== 50) {
    add(
      issues,
      "taskSurfaceParity",
      "must contain exactly 50 identity-bound parity records"
    );
    return;
  }
  const sandboxes = new Set();
  values.forEach((entry, index) => {
    const path = `taskSurfaceParity[${index}]`;
    const selected = Array.isArray(selectedTasks)
      ? selectedTasks[index]
      : undefined;
    exactKeys(entry, SURFACE_INPUT_KEYS, path, issues);
    if (!isRecord(entry)) return;
    for (const field of [
      "ordinal",
      "taskId",
      "sourceTaskId",
      "source",
      "surface"
    ]) {
      if (entry[field] !== selected?.[field]) {
        add(
          issues,
          `${path}.${field}`,
          "must match the selected task at this ordinal"
        );
      }
    }
    exactKeys(
      entry.surfaceParity,
      SURFACE_PARITY_KEYS,
      `${path}.surfaceParity`,
      issues
    );
    const parity = entry.surfaceParity;
    const expected = {
      profileId: release?.parityProfile?.profileId,
      controllerReceiptProtocol:
        release?.parityProfile?.controllerReceiptProtocol,
      compositionFingerprint:
        release?.agentCompositionFingerprint,
      toolInventorySha256:
        release?.parityProfile?.toolInventorySha256,
      approvalMode: release?.parityProfile?.approvalMode,
      durabilityBackend:
        release?.parityProfile?.durabilityBackend,
      rsiEnabled: false
    };
    for (const [field, value] of Object.entries(expected)) {
      if (parity?.[field] !== value) {
        add(
          issues,
          `${path}.surfaceParity.${field}`,
          "must match the frozen release parity profile"
        );
      }
    }
    assertSha(
      parity?.promptSha256,
      `${path}.surfaceParity.promptSha256`,
      issues
    );
    assertSha(
      parity?.sandboxIdentitySha256,
      `${path}.surfaceParity.sandboxIdentitySha256`,
      issues
    );
    if (sandboxes.has(parity?.sandboxIdentitySha256)) {
      add(
        issues,
        `${path}.surfaceParity.sandboxIdentitySha256`,
        "must be unique across all selected tasks"
      );
    }
    sandboxes.add(parity?.sandboxIdentitySha256);
  });
}

function validatePrepared(prepared, issues) {
  exactKeys(prepared, PREPARED_KEYS, "prepared", issues);
  if (!isRecord(prepared)) return;
  const manifest = prepared.unsignedManifest;
  if (!isRecord(manifest)) {
    add(issues, "prepared.unsignedManifest", "must be an object");
    return;
  }
  if (!Array.isArray(manifest.approvals)
    || manifest.approvals.length !== 0) {
    add(
      issues,
      "prepared.unsignedManifest.approvals",
      "must remain empty until signed approvals are attached"
    );
  }
  const expectedPayload = final50ApprovalPayload(manifest);
  if (canonicalizeFinal50Json(prepared.approvalPayload)
    !== canonicalizeFinal50Json(expectedPayload)) {
    add(
      issues,
      "prepared.approvalPayload",
      "does not match the normative unsigned manifest projection"
    );
  }
  const expectedBytes = canonicalBytes(expectedPayload);
  if (!isBytes(prepared.approvalPayloadBytes)
    || !Buffer.from(prepared.approvalPayloadBytes).equals(expectedBytes)) {
    add(
      issues,
      "prepared.approvalPayloadBytes",
      "must be the exact canonical approval payload bytes"
    );
  }
  const expectedDigest =
    deriveFinal50ApprovalPayloadSha256(manifest);
  if (prepared.approvalPayloadSha256 !== expectedDigest
    || manifest.selection?.approvalPayloadSha256 !== expectedDigest
    || sha256Hex(expectedBytes) !== expectedDigest) {
    add(
      issues,
      "prepared.approvalPayloadSha256",
      "must match every normative approval payload representation"
    );
  }
  assertSha(
    prepared.artifactEnvelopeSha256,
    "prepared.artifactEnvelopeSha256",
    issues
  );
}

function validateApprovals(approvals, expectedDigest, issues) {
  if (!Array.isArray(approvals) || approvals.length < 2) {
    add(issues, "approvals", "must contain at least two signed approvals");
    return;
  }
  const reviewers = new Set();
  const reviewerKeyIds = new Set();
  const publicKeySha256s = new Set();
  const identities = new Set();
  approvals.forEach((approval, index) => {
    const path = `approvals[${index}]`;
    exactKeys(approval, APPROVAL_KEYS, path, issues);
    if (!isRecord(approval)) return;
    assertNonEmptyString(approval.reviewer, `${path}.reviewer`, issues);
    assertNonEmptyString(
      approval.reviewerKeyId,
      `${path}.reviewerKeyId`,
      issues
    );
    assertSha(approval.publicKeySha256, `${path}.publicKeySha256`, issues);
    assertCanonicalIsoDate(approval.signedAt, `${path}.signedAt`, issues);
    assertApprovalUnique(
      reviewers,
      approval.reviewer,
      `${path}.reviewer`,
      issues
    );
    assertApprovalUnique(
      reviewerKeyIds,
      approval.reviewerKeyId,
      `${path}.reviewerKeyId`,
      issues
    );
    assertApprovalUnique(
      publicKeySha256s,
      approval.publicKeySha256,
      `${path}.publicKeySha256`,
      issues
    );
    const identity = canonicalApprovalIdentity(approval);
    assertApprovalUnique(
      identities,
      identity,
      path,
      issues,
      "must not duplicate an authenticated reviewer identity"
    );
    if (approval.approvalPayloadSha256 !== expectedDigest) {
      add(
        issues,
        `${path}.approvalPayloadSha256`,
        "must match the prepared approval payload"
      );
    }
    if (approval.signatureAlgorithm !== "ed25519") {
      add(issues, `${path}.signatureAlgorithm`, "must be ed25519");
    }
    const envelope = final50ApprovalSigningEnvelope(approval);
    exactKeys(
      envelope,
      APPROVAL_ENVELOPE_KEYS,
      `${path}.signingEnvelope`,
      issues
    );
    try {
      final50ApprovalMessage(approval);
    } catch {
      add(
        issues,
        `${path}.signingEnvelope`,
        "cannot form the normative approval message"
      );
    }
  });
}

function assertApprovalUnique(values, value, path, issues, message = "must be unique across approvals") {
  if (values.has(value)) {
    add(issues, path, message);
    return;
  }
  values.add(value);
}

function canonicalApprovals(approvals) {
  return approvals
    .map((approval) => structuredClone(approval))
    .sort((left, right) => compareText(
      canonicalApprovalIdentity(left),
      canonicalApprovalIdentity(right)
    ));
}

function canonicalApprovalIdentity(approval) {
  // These fields are part of the Ed25519 signing envelope and are also
  // independently authorized by the normative validator.
  return canonicalizeFinal50Json([
    approval.reviewer,
    approval.reviewerKeyId,
    approval.publicKeySha256
  ]);
}

function validateArtifactEnvelope(artifacts, issues) {
  exactKeys(artifacts, ARTIFACT_KEYS, "artifacts", issues);
  if (!isRecord(artifacts)) return;
  assertSha(
    artifacts.trustedReleaseAuthorizationAuthorityFingerprintSha256,
    "artifacts.trustedReleaseAuthorizationAuthorityFingerprintSha256",
    issues
  );
  for (const field of ARTIFACT_KEYS.filter((field) =>
    field.endsWith("Bytes") && !SOURCE_ARTIFACT_MAP_KEYS.includes(field)
      && ![
        "evaluatorImplementationBytes",
        "taskMaterialBytes",
        "taskPayloadBytes",
        "promptBytes"
      ].includes(field)
  )) {
    if (!isBytes(artifacts[field])) {
      add(issues, `artifacts.${field}`, "non-empty exact bytes are required");
    }
  }
  for (const field of SOURCE_ARTIFACT_MAP_KEYS) {
    exactKeys(
      artifacts[field],
      FINAL50_SOURCES,
      `artifacts.${field}`,
      issues
    );
    if (isRecord(artifacts[field])) {
      for (const source of FINAL50_SOURCES) {
        if (!isBytes(artifacts[field][source])) {
          add(
            issues,
            `artifacts.${field}.${source}`,
            "non-empty exact bytes are required"
          );
        }
      }
    }
  }

  const candidateManifest = decodeCanonicalJson(
    artifacts.candidateManifestBytes,
    "artifacts.candidateManifestBytes",
    issues
  );
  const candidates = Array.isArray(candidateManifest?.candidates)
    ? candidateManifest.candidates
    : [];
  if (!Array.isArray(candidateManifest?.candidates)) {
    add(
      issues,
      "artifacts.candidateManifestBytes",
      "must encode a candidate manifest with a candidates array"
    );
  }
  const taskArtifactKeys = candidates.map(
    (candidate) => `${candidate?.source}\0${candidate?.sourceTaskId}`
  );
  const evaluatorKeys = [...new Set(candidates.map(
    (candidate) => candidate?.evaluator?.implementation
  ))].filter((value) => typeof value === "string").sort();
  for (const field of [
    "taskMaterialBytes",
    "taskPayloadBytes",
    "promptBytes"
  ]) {
    exactKeys(
      artifacts[field],
      taskArtifactKeys,
      `artifacts.${field}`,
      issues
    );
    assertByteMap(artifacts[field], `artifacts.${field}`, issues);
  }
  exactKeys(
    artifacts.evaluatorImplementationBytes,
    evaluatorKeys,
    "artifacts.evaluatorImplementationBytes",
    issues
  );
  assertByteMap(
    artifacts.evaluatorImplementationBytes,
    "artifacts.evaluatorImplementationBytes",
    issues
  );
}

function validateEvaluator(value, path, issues) {
  exactKeys(value, EVALUATOR_KEYS, path, issues);
  if (!isRecord(value)) return;
  for (const field of ["kind", "implementation", "authority"]) {
    assertNonEmptyString(value[field], `${path}.${field}`, issues);
  }
  assertSha(value.implementationSha256, `${path}.implementationSha256`, issues);
  if (value.privateMaterialIsolated !== true) {
    add(issues, `${path}.privateMaterialIsolated`, "must be true");
  }
}

function decodeCanonicalJson(value, path, issues) {
  if (!isBytes(value)) return undefined;
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true
    }).decode(value);
    const parsed = JSON.parse(text);
    if (canonicalizeFinal50Json(parsed) !== text) {
      add(issues, path, "must use canonical JSON encoding");
    }
    return parsed;
  } catch {
    add(issues, path, "must contain valid UTF-8 JSON");
    return undefined;
  }
}

function assertByteMap(value, path, issues) {
  if (!isRecord(value)) return;
  for (const [key, bytes] of Object.entries(value)) {
    if (!isBytes(bytes)) {
      add(issues, `${path}.${key}`, "non-empty exact bytes are required");
    }
  }
}

function exactKeys(value, expected, path, issues) {
  if (!isRecord(value)) {
    add(issues, path, "must be an object");
    return;
  }
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (actual.length !== sortedExpected.length
    || actual.some((key, index) => key !== sortedExpected[index])) {
    add(
      issues,
      path,
      `must contain exactly: ${sortedExpected.join(", ")}`
    );
  }
}

function assertSha(value, path, issues) {
  if (!SHA256.test(value ?? "")) {
    add(issues, path, "must be a lowercase SHA-256");
  }
}

function assertNonEmptyString(value, path, issues) {
  if (typeof value !== "string"
    || value.length === 0
    || value !== value.trim()) {
    add(issues, path, "must be a non-empty trimmed string");
  }
}

function assertCanonicalIsoDate(value, path, issues) {
  if (typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) {
    add(issues, path, "must be a canonical ISO-8601 timestamp");
  }
}

function integerInRange(value, minimum, maximum, path, issues) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    add(
      issues,
      path,
      `must be an integer from ${minimum} through ${maximum}`
    );
  }
}

function canonicalBytes(value) {
  return Buffer.from(canonicalizeFinal50Json(value), "utf8");
}

function deriveArtifactEnvelopeSha256(artifacts) {
  return sha256Hex(
    "omega-final-50/freeze-artifact-envelope/v1\n"
    + canonicalizeFinal50Json(artifactCommitment(artifacts))
  );
}

function artifactCommitment(value) {
  if (isBytes(value)) {
    return {
      byteLength: value.byteLength,
      sha256: sha256Hex(value)
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => artifactCommitment(item));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        artifactCommitment(item)
      ])
    );
  }
  return value;
}

function snapshotInput(value, path, issues, seen = new WeakSet()) {
  const byteView = getByteView(value);
  if (byteView !== undefined) {
    if (isSharedArrayBuffer(byteView.backingStore)) {
      add(
        issues,
        path,
        "SharedArrayBuffer-backed byte views are not accepted"
      );
      return value;
    }
    return Buffer.from(new Uint8Array(
      byteView.backingStore,
      byteView.byteOffset,
      byteView.byteLength
    ));
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      add(issues, path, "must not contain a reference cycle");
      return value;
    }
    seen.add(value);
    const copy = value.map((item, index) =>
      snapshotInput(item, `${path}[${index}]`, issues, seen)
    );
    seen.delete(value);
    return copy;
  }
  if (isRecord(value)) {
    if (seen.has(value)) {
      add(issues, path, "must not contain a reference cycle");
      return value;
    }
    seen.add(value);
    const copy =
      Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key,
        snapshotInput(item, `${path}.${key}`, issues, seen)
      ]));
    seen.delete(value);
    return copy;
  }
  return value;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBytes(value) {
  const byteView = getByteView(value);
  return byteView !== undefined
    && byteView.byteLength > 0
    && !isSharedArrayBuffer(byteView.backingStore);
}

function getByteView(value) {
  if (!(value instanceof Uint8Array)) return undefined;
  try {
    // Do not trust subclass-overridable typed-array properties at a security
    // boundary; these intrinsic accessors read the actual internal slots.
    return {
      backingStore: TYPED_ARRAY_BUFFER_GETTER.call(value),
      byteLength: TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value),
      byteOffset: TYPED_ARRAY_BYTE_OFFSET_GETTER.call(value)
    };
  } catch {
    return undefined;
  }
}

function isSharedArrayBuffer(value) {
  if (SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER === undefined) return false;
  try {
    SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(value);
    return true;
  } catch {
    return false;
  }
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function add(issues, path, message) {
  issues.push({ path, message });
}

function fail(issues) {
  if (issues.length > 0) {
    throw new Final50FreezeAssemblerError(issues);
  }
}

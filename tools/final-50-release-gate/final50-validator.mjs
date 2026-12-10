import {
  createHash,
  createPublicKey,
  verify as verifySignature
} from "node:crypto";
import { readFileSync } from "node:fs";
import { TextDecoder } from "node:util";

export const FINAL50_SOURCES = Object.freeze([
  "terminal-bench-2.1",
  "swe-bench-verified",
  "bfcl",
  "tau2",
  "webarena",
  "gaia",
  "coding-bench",
  "spider2",
  "assistantbench",
  "toolathlon"
]);

export const FINAL50_SOURCE_RULES = Object.freeze({
  "terminal-bench-2.1": sourceRule(
    "terminal-systems",
    "evaluateTerminalBenchTask",
    ["tui", "web-chat", "web-chat", "managed-agent", "managed-agent"]
  ),
  "swe-bench-verified": sourceRule(
    "repository-repair",
    "evaluateSWEbenchEnvironment",
    ["tui", "web-chat", "web-chat", "managed-agent", "managed-agent"]
  ),
  bfcl: sourceRule(
    "function-calling",
    "evaluateBfclTask",
    ["tui", "web-chat", "web-chat", "managed-agent", "managed-agent"]
  ),
  tau2: sourceRule(
    "customer-support",
    "evaluateTau2Task",
    ["tui", "tui", "web-chat", "managed-agent", "managed-agent"]
  ),
  webarena: sourceRule(
    "browser-operation",
    "evaluateWebArenaOfficialTask",
    ["tui", "tui", "web-chat", "managed-agent", "managed-agent"]
  ),
  gaia: sourceRule(
    "research-files",
    "evaluateGaiaAnswer",
    ["tui", "tui", "web-chat", "managed-agent", "managed-agent"]
  ),
  "coding-bench": sourceRule(
    "code-generation",
    "evaluateCodingBenchTask",
    ["tui", "tui", "web-chat", "web-chat", "managed-agent"]
  ),
  spider2: sourceRule(
    "data-sql",
    "evaluateSpider2Answer",
    ["tui", "tui", "web-chat", "web-chat", "managed-agent"]
  ),
  assistantbench: sourceRule(
    "web-research",
    "evaluateAssistantBenchAnswer",
    ["tui", "tui", "web-chat", "web-chat", "managed-agent"]
  ),
  toolathlon: sourceRule(
    "multi-tool-productivity",
    "evaluateToolathlonTask",
    ["tui", "tui", "web-chat", "web-chat", "managed-agent"]
  )
});

export const FINAL50_EVALUATOR_AUTHORITIES = Object.freeze([
  "official-runtime",
  "official-checker",
  "faithful-official-port"
]);

const SHA256 = /^[0-9a-f]{64}$/;
const GIT_OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const NORMALIZED_TOKEN = /^[a-z0-9][a-z0-9._+/:@-]*$/i;
const SEMANTIC_VARIANT_TOKEN = /^[a-z0-9][a-z0-9._+/:@-]*$/;
const MAX_RELEASE_AUTHORIZATION_BYTES = 64 * 1024;
const MAX_CAMPAIGN_ID_CHARACTERS = 128;
const MAX_FINAL50_ARTIFACT_BYTES = 16 * 1024 * 1024;
const MAX_FINAL50_ARTIFACT_AGGREGATE_BYTES = 64 * 1024 * 1024;
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "buffer"
).get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteOffset"
).get;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteLength"
).get;
const SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER =
  typeof SharedArrayBuffer === "undefined"
    ? undefined
    : Object.getOwnPropertyDescriptor(
      SharedArrayBuffer.prototype,
      "byteLength"
    ).get;
const SURFACE_TOTALS = Object.freeze({
  tui: 17,
  "web-chat": 17,
  "managed-agent": 16
});
const PARITY_PROFILE = Object.freeze({
  profileId: "alpha-parity-v1",
  controllerReceiptProtocol: "omega-alpha-parity-receipt/v4",
  approvalMode: "frozen-policy",
  durabilityBackend: "task-scoped",
  rsiEnabled: false
});
export const FINAL50_SOURCE_DIVERSITY_KEYS = Object.freeze({
  "terminal-bench-2.1": Object.freeze([
    "jobVariantSignature",
    "categoryTagSignature"
  ]),
  "swe-bench-verified": Object.freeze([
    "jobVariantSignature",
    "repository"
  ]),
  bfcl: Object.freeze([
    "jobVariantSignature",
    "category"
  ]),
  tau2: Object.freeze([
    "jobVariantSignature",
    "evaluationActionSignature"
  ]),
  webarena: Object.freeze([
    "jobVariantSignature",
    "site"
  ]),
  gaia: Object.freeze([
    "jobVariantSignature",
    "level",
    "fileBacked"
  ]),
  "coding-bench": Object.freeze([
    "jobVariantSignature",
    "dataset"
  ]),
  spider2: Object.freeze([
    "jobVariantSignature",
    "database"
  ]),
  assistantbench: Object.freeze([
    "jobVariantSignature",
    "difficulty"
  ]),
  toolathlon: Object.freeze([
    "jobVariantSignature",
    "taskName",
    "toolSetSignature"
  ])
});
const APPROVAL_DOMAIN = "omega-final-50/approval/v1\n";
const TOP_LEVEL_KEYS = Object.freeze([
  "protocol",
  "frozenAt",
  "policy",
  "release",
  "selection",
  "limits",
  "campaign",
  "sourceTotals",
  "surfaceTotals",
  "thresholds",
  "tasks",
  "approvals"
]);
const TASK_KEYS = Object.freeze([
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
  "surfaceParity",
  "benchmarkTimeoutMs",
  "scoredAttempts"
]);
const CANDIDATE_KEYS = Object.freeze([
  "taskId",
  "sourceTaskId",
  "source",
  "jobType",
  "sourceRevision",
  "sourceLockSha256",
  "taskMaterialSha256",
  "promptSha256",
  "diversityKeys",
  "evaluator",
  "benchmarkTimeoutMs"
]);
const TASK_MATERIAL_KEYS = Object.freeze([
  "protocol",
  "taskId",
  "sourceTaskId",
  "source",
  "sourceRevision",
  "jobType",
  "promptSha256",
  "diversityKeys",
  "evaluator",
  "benchmarkTimeoutMs",
  "payloadSha256"
]);
const SOURCE_LOCK_KEYS = Object.freeze([
  "protocol",
  "source",
  "sourceRevision",
  "officialSnapshotSha256",
  "eligibilityExtractorSha256",
  "readinessSnapshotSha256",
  "quarantineLedgerSha256",
  "priorAttemptLedgerSha256",
  "eligibleTaskMaterialSha256"
]);
const SELECTION_ENTROPY_KEYS = Object.freeze([
  "protocol",
  "campaignId",
  "precommitmentSha256",
  "entropyHex",
  "precommitPublicationReceiptSha256",
  "issuanceSequence",
  "issuedAt",
  "issuer"
]);
const SELECTOR_DEPENDENCY_BUNDLE_PROTOCOL =
  "omega-final-50-selector-dependency-bundle/v1";
const SELECTOR_DEPENDENCY_PATHS = Object.freeze([
  "tools/final-50-release-gate/final50-validator.mjs",
  "tools/final-50-selector.mjs"
]);
const PRECOMMIT_PROTOCOL = "omega-final-50-selector-precommitment/v1";
export const FINAL50_RELEASE_AUTHORIZATION_PROTOCOL =
  "omega-final-50-release-authorization/v1";
const RELEASE_AUTHORIZATION_KEYS = Object.freeze([
  "protocol",
  "statement",
  "signature"
]);
const RELEASE_AUTHORIZATION_STATEMENT_KEYS = Object.freeze([
  "campaignId",
  "launcherSha256",
  "nodeSha256",
  "releaseGitCommit",
  "releaseGitTree",
  "selectorSha256",
  "sourceLockSetSha256",
  "registryPublicKeyFingerprintSha256",
  "registryRootIdentitySha256",
  "policySha256",
  "buildArtifactSha256",
  "modelConfigSha256",
  "compositionSha256",
  "toolInventorySha256",
  "authorityKeyFingerprintSha256",
  "authorizedAt"
]);
const PRECOMMIT_RECEIPT_PROTOCOL =
  "omega-final-50-precommit-publication-receipt/v1";
const ISSUANCE_RECEIPT_PROTOCOL =
  "omega-final-50-selection-issuance-receipt/v1";
const ENTROPY_TRUST_BOUNDARY =
  "signed-precommit-and-single-issuance-registry/v1";
const PRECOMMIT_KEYS = Object.freeze([
  "protocol",
  "releaseInput",
  "selectorPath",
  "selectorSha256",
  "selectorDependencyClosure",
  "sourceLockSetSha256",
  "candidateManifestSha256",
  "precommitmentSha256",
  "entropyTrustBoundary",
  "registryPublicKeyFingerprintSha256",
  "registryRootIdentitySha256",
  "releaseAuthorizationSha256",
  "releaseAuthorizationAuthorityFingerprintSha256"
]);
const RELEASE_INPUT_KEYS = Object.freeze([
  "campaignId",
  "launcherSha256",
  "nodeSha256",
  "releaseGitCommit",
  "releaseGitTree",
  "buildArtifactSha256",
  "agentCompositionFingerprint",
  "parityProfile",
  "model",
  "policySha256",
  "thresholds"
]);
const RECEIPT_KEYS = Object.freeze(["protocol", "statement", "signature"]);
const PRECOMMIT_RECEIPT_STATEMENT_KEYS = Object.freeze([
  "campaignId",
  "precommitmentSha256",
  "precommitmentArtifactSha256",
  "publishedAt",
  "publisher",
  "registryKeyFingerprintSha256",
  "registryRootIdentitySha256"
]);
const ISSUANCE_RECEIPT_STATEMENT_KEYS = Object.freeze([
  "campaignId",
  "precommitmentSha256",
  "precommitPublicationReceiptSha256",
  "selectionEntropySha256",
  "issuanceSequence",
  "consumedAt",
  "registryKeyFingerprintSha256",
  "registryRootIdentitySha256"
]);
const EVALUATOR_KEYS = Object.freeze([
  "kind",
  "implementation",
  "implementationSha256",
  "authority",
  "privateMaterialIsolated"
]);
const PARITY_KEYS = Object.freeze([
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
const KNOWN_FINAL50_ARTIFACT_FIELDS = Object.freeze([
  "releaseAuthorizationBytes",
  "releaseAuthorizationAuthoritySpkiBytes",
  "trustedReleaseAuthorizationAuthorityFingerprintSha256",
  "policyBytes",
  "selectorBytes",
  "registryPublicKeySpkiBytes",
  "candidateManifestBytes",
  "sourceLockSetBytes",
  "sourceLockBytes",
  "officialSourceSnapshotBytes",
  "eligibilityExtractorBytes",
  "readinessSnapshotBytes",
  "quarantineLedgerBytes",
  "priorAttemptLedgerBytes",
  "reviewerAuthorizationBytes",
  "trustedReviewerAuthorizationSha256",
  "buildArtifactBytes",
  "modelConfigBytes",
  "compositionBytes",
  "toolInventoryBytes",
  "evaluatorImplementationBytes",
  "taskMaterialBytes",
  "taskPayloadBytes",
  "promptBytes",
  "precommitmentArtifactBytes",
  "precommitPublicationReceiptBytes",
  "selectionEntropyBytes",
  "selectionIssuanceReceiptBytes",
  "trustedSourceLockSetSha256"
]);
const SOURCE_EVIDENCE_ARTIFACT_MAP_FIELDS = Object.freeze([
  "sourceLockBytes",
  "officialSourceSnapshotBytes",
  "eligibilityExtractorBytes",
  "readinessSnapshotBytes",
  "quarantineLedgerBytes",
  "priorAttemptLedgerBytes"
]);
const TASK_ARTIFACT_MAP_FIELDS = Object.freeze([
  "taskMaterialBytes",
  "taskPayloadBytes",
  "promptBytes"
]);
const FINAL50_EVALUATOR_IMPLEMENTATIONS = Object.freeze(
  [...new Set(Object.values(FINAL50_SOURCE_RULES).map(
    ({ evaluator }) => evaluator
  ))].sort(compareFinal50Text)
);

export function canonicalizeFinal50Json(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeFinal50Json).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalizeFinal50Json(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export class Final50ReleaseAuthorizationError extends TypeError {
  constructor(issues) {
    const stable = issues.map(({ path, message }) => ({ path, message }));
    super(`Invalid Final-50 release authorization:\n${stable
      .map(({ path, message }) => `- ${path}: ${message}`)
      .join("\n")}`);
    this.name = "Final50ReleaseAuthorizationError";
    this.issues = stable;
  }
}

export function canonicalFinal50ReleaseAuthorizationSigningBytes(
  authorization
) {
  const issues = [];
  const fail = (path, message) => issues.push({ path, message });
  const snapshot = cloneFinal50ArtifactInputs(authorization);
  assertExactKeys(
    snapshot,
    ["protocol", "statement"],
    "releaseAuthorizationSigningEnvelope",
    fail
  );
  if (snapshot?.protocol !== FINAL50_RELEASE_AUTHORIZATION_PROTOCOL) {
    fail("releaseAuthorizationSigningEnvelope.protocol", "unsupported protocol");
  }
  assertReleaseAuthorizationStatement(
    snapshot?.statement,
    "releaseAuthorizationSigningEnvelope.statement",
    fail
  );
  if (issues.length > 0) {
    throw new Final50ReleaseAuthorizationError(issues);
  }
  return Buffer.from(canonicalizeFinal50Json({
    protocol: snapshot.protocol,
    statement: snapshot.statement
  }), "utf8");
}

export function verifyFinal50ReleaseAuthorization(input = {}) {
  const issues = [];
  const fail = (path, message) => issues.push({ path, message });
  const snapshot = snapshotFinal50ArtifactInputs(input);
  if (snapshot.issues.length > 0) {
    throw new Final50ReleaseAuthorizationError(snapshot.issues);
  }
  const sizeIssue = releaseAuthorizationSizeIssue(snapshot.value);
  if (sizeIssue !== undefined) {
    throw new Final50ReleaseAuthorizationError([sizeIssue]);
  }
  const result = validateFinal50ReleaseAuthorizationArtifacts(
    snapshot.value,
    fail
  );
  if (issues.length > 0) {
    throw new Final50ReleaseAuthorizationError(issues);
  }
  return result;
}

export function deriveFinal50Precommitment(manifest) {
  return sha256Hex(
    "omega-final-50/precommitment/v1\n"
    + canonicalizeFinal50Json({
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
}

export function deriveFinal50Seed(manifest) {
  return sha256Hex(
    "omega-final-50/v1\n"
    + `${manifest.selection.precommitmentSha256}\n`
    + manifest.selection.entropyHex
  );
}

export function deriveFinal50CandidateRank(derivedSeed, taskMaterialSha256) {
  return sha256Hex(
    `omega-final-50/rank/v1\n${derivedSeed}\n${taskMaterialSha256}`
  );
}

export function deriveFinal50JobSignature(task) {
  const jobVariantSignature = task?.diversityKeys?.jobVariantSignature;
  if (typeof jobVariantSignature !== "string"
    || !SEMANTIC_VARIANT_TOKEN.test(jobVariantSignature)) {
    throw new TypeError(
      "diversityKeys.jobVariantSignature must be a strict lowercase canonical normalized token"
    );
  }
  return sha256Hex(
    "omega-final-50/semantic-job-signature/v1\n"
    + canonicalizeFinal50Json({
      jobVariantSignature
    })
  );
}

export function final50SurfacePlan(source, derivedSeed) {
  const rule = FINAL50_SOURCE_RULES[source];
  if (rule === undefined) return [];
  const digest = createHash("sha256")
    .update("omega-final-50/surface-rotation/v1\n")
    .update(derivedSeed)
    .update("\n")
    .update(source)
    .digest();
  const rotation = digest.readUInt32BE(0) % rule.surfaces.length;
  return [
    ...rule.surfaces.slice(rotation),
    ...rule.surfaces.slice(0, rotation)
  ];
}

export function final50ApprovalPayload(manifest) {
  const payload = structuredClone(manifest);
  delete payload.approvals;
  if (isRecord(payload.selection)) {
    delete payload.selection.approvalPayloadSha256;
  }
  return payload;
}

export function deriveFinal50ApprovalPayloadSha256(manifest) {
  return sha256Hex(canonicalizeFinal50Json(final50ApprovalPayload(manifest)));
}

export function final50ApprovalSigningEnvelope(approval) {
  return {
    reviewer: approval.reviewer,
    reviewerKeyId: approval.reviewerKeyId,
    publicKeySha256: approval.publicKeySha256,
    signedAt: approval.signedAt,
    approvalPayloadSha256: approval.approvalPayloadSha256
  };
}

export function final50ApprovalMessage(approval) {
  return Buffer.from(
    APPROVAL_DOMAIN
    + canonicalizeFinal50Json(final50ApprovalSigningEnvelope(approval)),
    "utf8"
  );
}

export function selectFinal50Candidates(candidateManifest, derivedSeed) {
  const errors = [];
  const selected = [];
  const earlierSourceSignatures = new Set();
  const candidates = Array.isArray(candidateManifest?.candidates)
    ? candidateManifest.candidates
    : [];
  candidates.forEach((candidate, index) => {
    const path = `candidateManifest.candidates[${index}].diversityKeys`;
    assertDiversityObject(
      candidate?.diversityKeys,
      path,
      (path, message) => errors.push({ path, message })
    );
    assertJobVariantSignature(
      candidate?.diversityKeys?.jobVariantSignature,
      `${path}.jobVariantSignature`,
      (path, message) => errors.push({ path, message })
    );
  });
  if (errors.length > 0) return { selected, errors };

  for (const source of FINAL50_SOURCES) {
    const ranked = candidates
      .filter((candidate) => candidate.source === source)
      .map((candidate) => ({
        candidate,
        rank: deriveFinal50CandidateRank(
          derivedSeed,
          candidate.taskMaterialSha256
        ),
        signature: deriveFinal50JobSignature(candidate)
      }))
      .sort(
        (left, right) => compareFinal50Text(left.rank, right.rank)
          || compareFinal50Text(
            left.candidate.sourceTaskId,
            right.candidate.sourceTaskId
          )
      );
    const accepted = ranked
      .filter((entry) => !earlierSourceSignatures.has(entry.signature))
      .slice(0, 5);
    if (accepted.length !== 5) {
      errors.push({
        path: `candidateManifest.${source}`,
        message: "cannot select five signatures not accepted by an earlier source"
      });
      continue;
    }
    errors.push(...diversityErrors(
      source,
      accepted.map((entry) => entry.candidate),
      `candidateManifest.${source}`
    ));
    selected.push(...accepted);
    for (const entry of accepted) {
      earlierSourceSignatures.add(entry.signature);
    }
  }
  return { selected, errors };
}

export function validateFinal50SelectionInputs(artifacts = {}) {
  const snapshot = snapshotFinal50ArtifactInputs(artifacts);
  if (snapshot.issues.length > 0) return snapshot.issues;
  const errors = [];
  const fail = (path, message) => errors.push({ path, message });
  validateFinal50SelectionInputsInternal(
    snapshot.value,
    fail
  );
  return errors;
}

export async function validateFinal50FreezeManifest(manifest, artifacts = {}) {
  const manifestSnapshot = snapshotFinal50ManifestInput(manifest);
  if (manifestSnapshot.issues.length > 0) return manifestSnapshot.issues;
  const snapshot = snapshotFinal50ArtifactInputs(artifacts);
  if (snapshot.issues.length > 0) return snapshot.issues;
  const sizeIssue = releaseAuthorizationSizeIssue(snapshot.value);
  if (sizeIssue !== undefined) return [sizeIssue];
  return validateFinal50FreezeManifestInternal(
    manifestSnapshot.value,
    snapshot.value,
    assertSignedApprovals
  );
}

export async function validateFinal50UnsignedFreezeManifest(
  manifest,
  artifacts = {}
) {
  const manifestSnapshot = snapshotFinal50ManifestInput(manifest);
  if (manifestSnapshot.issues.length > 0) return manifestSnapshot.issues;
  const snapshot = snapshotFinal50ArtifactInputs(artifacts);
  if (snapshot.issues.length > 0) return snapshot.issues;
  const sizeIssue = releaseAuthorizationSizeIssue(snapshot.value);
  if (sizeIssue !== undefined) return [sizeIssue];
  return validateFinal50FreezeManifestInternal(
    manifestSnapshot.value,
    snapshot.value,
    assertUnsignedApprovals
  );
}

async function validateFinal50FreezeManifestInternal(
  manifest,
  artifacts,
  approvalAssertion
) {
  const errors = [];
  const fail = (path, message) => errors.push({ path, message });
  if (!isRecord(manifest)) {
    return [{ path: "$", message: "manifest must be an object" }];
  }
  assertKnownFinal50ArtifactFields(artifacts, fail);
  assertExactKeys(manifest, TOP_LEVEL_KEYS, "$", fail);
  assertManifestStructure(manifest, fail);
  if (!isRecord(manifest.policy)
    || !isRecord(manifest.release)
    || !isRecord(manifest.selection)) {
    return errors;
  }

  const releaseAuthorization =
    validateFinal50ReleaseAuthorizationArtifacts({
      releaseAuthorizationBytes: artifacts.releaseAuthorizationBytes,
      releaseAuthorizationAuthoritySpkiBytes:
        artifacts.releaseAuthorizationAuthoritySpkiBytes,
      trustedReleaseAuthorizationAuthorityFingerprintSha256:
        artifacts
          .trustedReleaseAuthorizationAuthorityFingerprintSha256
    }, fail);
  const authorized = releaseAuthorization.statement ?? {};
  validateFinal50ReleaseAuthorizationBindings({
    manifest,
    artifacts,
    authorized,
    releaseAuthorizationSha256:
      releaseAuthorization.releaseAuthorizationSha256,
    authorityFingerprint:
      releaseAuthorization.authorityKeyFingerprintSha256,
    fail
  });
  verifyRequiredArtifact(
    fail,
    "selection.selectorSha256",
    manifest.selection.selectorSha256,
    artifacts.selectorBytes
  );
  const selectorDependencyBundle = validateSelectorDependencyBundle(
    artifacts.selectorBytes,
    fail
  );
  verifyRequiredArtifact(
    fail,
    "selection.candidateManifestSha256",
    manifest.selection.candidateManifestSha256,
    artifacts.candidateManifestBytes
  );
  verifyRequiredArtifact(
    fail,
    "selection.sourceLockSetSha256",
    manifest.selection.sourceLockSetSha256,
    artifacts.sourceLockSetBytes
  );
  verifyRequiredArtifact(
    fail,
    "selection.selectionEntropySha256",
    manifest.selection.selectionEntropySha256,
    artifacts.selectionEntropyBytes
  );
  if (!SHA256.test(artifacts.trustedReviewerAuthorizationSha256 ?? "")) {
    fail(
      "artifacts.trustedReviewerAuthorizationSha256",
      "trusted reviewer authorization digest is required from verifier configuration"
    );
  } else if (artifacts.trustedReviewerAuthorizationSha256
    !== manifest.selection.reviewerAuthorizationSha256) {
    fail(
      "selection.reviewerAuthorizationSha256",
      "must match the externally trusted reviewer authorization digest"
    );
  }
  verifyRequiredArtifact(
    fail,
    "selection.reviewerAuthorizationSha256",
    manifest.selection.reviewerAuthorizationSha256,
    artifacts.reviewerAuthorizationBytes
  );
  const selectionInputs = validateFinal50SelectionInputsInternal(
    {
      ...artifacts,
      trustedSourceLockSetSha256: authorized.sourceLockSetSha256
    },
    fail
  );
  const candidateManifest = selectionInputs.candidateManifest;
  const reviewerAuthorization = parseCanonicalJsonArtifact(
    "reviewerAuthorization",
    artifacts.reviewerAuthorizationBytes,
    fail
  );
  validateFinal50RegistryArtifacts({
    manifest,
    artifacts,
    selectorDependencyBundle,
    authorizedRegistryFingerprint:
      authorized.registryPublicKeyFingerprintSha256,
    authorizedRegistryRootIdentity:
      authorized.registryRootIdentitySha256,
    fail
  });
  const authorizedReviewers = validateReviewerAuthorization(
    reviewerAuthorization,
    fail
  );

  const precommitment = deriveFinal50Precommitment(manifest);
  if (manifest.selection.precommitmentSha256 !== precommitment) {
    fail(
      "selection.precommitmentSha256",
      "selection precommitment does not recompute"
    );
  }
  const derivedSeed = deriveFinal50Seed(manifest);
  if (manifest.selection.derivedSeedSha256 !== derivedSeed) {
    fail("selection.derivedSeedSha256", "derived seed does not recompute");
  }
  assertNoArtificialLimits(manifest, fail);
  assertCampaignPolicy(manifest, fail);
  assertThresholds(manifest, fail);

  const selection = selectFinal50Candidates(candidateManifest, derivedSeed);
  errors.push(...selection.errors);
  assertFrozenTasks(manifest, selection.selected, derivedSeed, fail);
  const approvalPayloadSha256 = assertApprovalPayloadDigest(manifest, fail);
  approvalAssertion(
    manifest,
    authorizedReviewers,
    approvalPayloadSha256,
    fail
  );
  return errors;
}

export async function assertValidFinal50FreezeManifest(manifest, artifacts = {}) {
  await assertAndSnapshotValidFinal50FreezeManifest(manifest, artifacts);
}

/**
 * Validate one detached input snapshot and return that exact snapshot to the
 * caller. Security-sensitive consumers must use this API instead of validating
 * caller-owned objects and then reading those objects again.
 */
export async function assertAndSnapshotValidFinal50FreezeManifest(
  manifest,
  artifacts = {}
) {
  const manifestSnapshot = snapshotFinal50ManifestInput(manifest);
  const artifactSnapshot = snapshotFinal50ArtifactInputs(artifacts);
  const errors = [
    ...manifestSnapshot.issues,
    ...artifactSnapshot.issues
  ];
  const sizeIssue = artifactSnapshot.value === undefined
    ? undefined
    : releaseAuthorizationSizeIssue(artifactSnapshot.value);
  if (sizeIssue !== undefined) errors.push(sizeIssue);
  if (errors.length === 0) {
    errors.push(...await validateFinal50FreezeManifestInternal(
      manifestSnapshot.value,
      artifactSnapshot.value,
      assertSignedApprovals
    ));
  }
  if (errors.length > 0) {
    throw new Error(
      `Invalid Final-50 freeze manifest:\n${errors
        .map((error) => `- ${error.path}: ${error.message}`)
        .join("\n")}`
    );
  }
  return {
    manifest: manifestSnapshot.value,
    artifacts: artifactSnapshot.value
  };
}

function validateFinal50ReleaseAuthorizationBindings({
  manifest,
  artifacts,
  authorized,
  releaseAuthorizationSha256,
  authorityFingerprint,
  fail
}) {
  const identityBindings = [
    ["campaignId", "selection.campaignId", manifest.selection?.campaignId],
    ["launcherSha256", "release.launcherSha256",
      manifest.release?.launcherSha256],
    ["nodeSha256", "release.nodeSha256", manifest.release?.nodeSha256],
    ["releaseGitCommit", "release.gitCommit", manifest.release?.gitCommit],
    ["releaseGitTree", "release.gitTree", manifest.release?.gitTree],
    ["selectorSha256", "selection.selectorSha256",
      manifest.selection?.selectorSha256],
    ["sourceLockSetSha256", "selection.sourceLockSetSha256",
      manifest.selection?.sourceLockSetSha256],
    [
      "registryPublicKeyFingerprintSha256",
      "selection.registryPublicKeyFingerprintSha256",
      manifest.selection?.registryPublicKeyFingerprintSha256
    ],
    [
      "registryRootIdentitySha256",
      "selection.registryRootIdentitySha256",
      manifest.selection?.registryRootIdentitySha256
    ],
    ["policySha256", "policy.sha256", manifest.policy?.sha256],
    ["buildArtifactSha256", "release.buildArtifactSha256",
      manifest.release?.buildArtifactSha256],
    ["modelConfigSha256", "release.model.configSha256",
      manifest.release?.model?.configSha256],
    [
      "compositionSha256",
      "release.agentCompositionFingerprint",
      manifest.release?.agentCompositionFingerprint
    ],
    [
      "toolInventorySha256",
      "release.parityProfile.toolInventorySha256",
      manifest.release?.parityProfile?.toolInventorySha256
    ]
  ];
  for (const [authorizationField, manifestPath, manifestValue]
    of identityBindings) {
    if (authorized?.[authorizationField] !== manifestValue) {
      fail(
        manifestPath,
        `must match releaseAuthorization.statement.${authorizationField}`
      );
    }
  }
  if (manifest.selection?.releaseAuthorizationSha256
    !== releaseAuthorizationSha256) {
    fail(
      "selection.releaseAuthorizationSha256",
      "must bind the exact signed release-authorization bytes"
    );
  }
  if (manifest.selection
    ?.releaseAuthorizationAuthorityFingerprintSha256
    !== authorityFingerprint) {
    fail(
      "selection.releaseAuthorizationAuthorityFingerprintSha256",
      "must match the externally pinned release-authority fingerprint"
    );
  }
  for (const [authorizationField, bytesField, manifestPath] of [
    ["policySha256", "policyBytes", "policy.sha256"],
    [
      "buildArtifactSha256",
      "buildArtifactBytes",
      "release.buildArtifactSha256"
    ],
    [
      "modelConfigSha256",
      "modelConfigBytes",
      "release.model.configSha256"
    ],
    [
      "compositionSha256",
      "compositionBytes",
      "release.agentCompositionFingerprint"
    ],
    [
      "toolInventorySha256",
      "toolInventoryBytes",
      "release.parityProfile.toolInventorySha256"
    ],
    ["selectorSha256", "selectorBytes", "selection.selectorSha256"],
    [
      "sourceLockSetSha256",
      "sourceLockSetBytes",
      "selection.sourceLockSetSha256"
    ]
  ]) {
    verifyRequiredArtifact(
      fail,
      manifestPath,
      authorized?.[authorizationField],
      artifacts[bytesField]
    );
  }
}

function assertManifestStructure(manifest, fail) {
  if (manifest.protocol !== "omega-final-50-freeze-manifest/v1") {
    fail("protocol", "unsupported protocol");
  }
  assertIsoDate(manifest.frozenAt, "frozenAt", fail);
  assertExactKeys(manifest.policy, ["path", "sha256"], "policy", fail);
  if (manifest.policy?.path
    !== "tools/final-50-release-gate/README.md") {
    fail("policy.path", "unexpected policy path");
  }
  assertSha(manifest.policy?.sha256, "policy.sha256", fail);

  assertExactKeys(
    manifest.release,
    [
      "gitCommit",
      "gitTree",
      "launcherSha256",
      "nodeSha256",
      "buildArtifactSha256",
      "agentCompositionFingerprint",
      "parityProfile",
      "model"
    ],
    "release",
    fail
  );
  for (const [path, value] of [
    ["release.gitCommit", manifest.release?.gitCommit],
    ["release.gitTree", manifest.release?.gitTree]
  ]) {
    if (!GIT_OBJECT_ID.test(value ?? "")) {
      fail(path, "must be a Git object id");
    }
  }
  assertSha(
    manifest.release?.launcherSha256,
    "release.launcherSha256",
    fail
  );
  assertSha(
    manifest.release?.nodeSha256,
    "release.nodeSha256",
    fail
  );
  assertSha(
    manifest.release?.buildArtifactSha256,
    "release.buildArtifactSha256",
    fail
  );
  assertSha(
    manifest.release?.agentCompositionFingerprint,
    "release.agentCompositionFingerprint",
    fail
  );
  assertExactKeys(
    manifest.release?.model,
    ["provider", "model", "authRoute", "configSha256"],
    "release.model",
    fail
  );
  for (const field of ["provider", "model", "authRoute"]) {
    assertNormalizedString(
      manifest.release?.model?.[field],
      `release.model.${field}`,
      fail
    );
  }
  assertSha(
    manifest.release?.model?.configSha256,
    "release.model.configSha256",
    fail
  );
  assertExactKeys(
    manifest.release?.parityProfile,
    [
      "profileId",
      "controllerReceiptProtocol",
      "toolInventorySha256",
      "approvalMode",
      "durabilityBackend",
      "rsiEnabled"
    ],
    "release.parityProfile",
    fail
  );
  for (const field of [
    "profileId",
    "controllerReceiptProtocol",
    "approvalMode",
    "durabilityBackend"
  ]) {
    assertNormalizedString(
      manifest.release?.parityProfile?.[field],
      `release.parityProfile.${field}`,
      fail
    );
  }
  assertSha(
    manifest.release?.parityProfile?.toolInventorySha256,
    "release.parityProfile.toolInventorySha256",
    fail
  );
  if (manifest.release?.parityProfile?.rsiEnabled !== false) {
    fail("release.parityProfile.rsiEnabled", "must be false");
  }
  for (const [field, expected] of Object.entries(PARITY_PROFILE)) {
    if (manifest.release?.parityProfile?.[field] !== expected) {
      fail(
        `release.parityProfile.${field}`,
        `must equal ${JSON.stringify(expected)}`
      );
    }
  }

  assertExactKeys(
    manifest.selection,
    [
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
      "rankingAlgorithm",
      "reviewerAuthorizationSha256",
      "approvalPayloadSha256"
    ],
    "selection",
    fail
  );
  assertNormalizedString(
    manifest.selection?.campaignId,
    "selection.campaignId",
    fail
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
    "derivedSeedSha256",
    "reviewerAuthorizationSha256",
    "approvalPayloadSha256"
  ]) {
    assertSha(
      manifest.selection?.[field],
      `selection.${field}`,
      fail
    );
  }
  assertNormalizedString(
    manifest.selection?.selectorPath,
    "selection.selectorPath",
    fail
  );
  if (manifest.selection?.selectorPath !== "tools/final-50-selector.mjs") {
    fail(
      "selection.selectorPath",
      "must be exactly tools/final-50-selector.mjs"
    );
  }
  if (manifest.selection?.seedDerivation !== "omega-final-50/v1") {
    fail("selection.seedDerivation", "unexpected seed derivation");
  }
  if (manifest.selection?.rankingAlgorithm !== "omega-final-50/rank/v1") {
    fail("selection.rankingAlgorithm", "unexpected ranking algorithm");
  }

  assertExactKeys(
    manifest.limits,
    [
      "tokenCap",
      "costCapUsd",
      "turnCap",
      "providerOperationCap",
      "terminalOperationCap",
      "continuationCap",
      "benchmarkNativeTimeouts"
    ],
    "limits",
    fail
  );
  assertExactKeys(
    manifest.campaign,
    [
      "attemptsPerTask",
      "modelFallbackAllowed",
      "crossTaskMemoryPromotion",
      "onlineAgentMutation",
      "freshTaskState",
      "privateGraderIsolation"
    ],
    "campaign",
    fail
  );
  assertExactKeys(manifest.sourceTotals, FINAL50_SOURCES, "sourceTotals", fail);
  assertExactKeys(
    manifest.surfaceTotals,
    Object.keys(SURFACE_TOTALS),
    "surfaceTotals",
    fail
  );
  assertExactKeys(
    manifest.thresholds,
    [
      "minimumHeadlinePasses",
      "minimumPassesPerSource",
      "minimumPassRatePerSurface",
      "maximumIntegrityViolations"
    ],
    "thresholds",
    fail
  );
  if (!Array.isArray(manifest.tasks)) {
    fail("tasks", "must be an array");
  }
  if (!Array.isArray(manifest.approvals)) {
    fail("approvals", "must be an array");
  }
}

function validateSelectionEntropy(value, manifest, fail) {
  assertExactKeys(value, SELECTION_ENTROPY_KEYS, "selectionEntropy", fail);
  if (value?.protocol !== "omega-final-50-selection-entropy/v2") {
    fail("selectionEntropy.protocol", "unsupported protocol");
  }
  assertSha(
    value?.precommitmentSha256,
    "selectionEntropy.precommitmentSha256",
    fail
  );
  assertSha(value?.entropyHex, "selectionEntropy.entropyHex", fail);
  assertSha(
    value?.precommitPublicationReceiptSha256,
    "selectionEntropy.precommitPublicationReceiptSha256",
    fail
  );
  assertIsoDate(value?.issuedAt, "selectionEntropy.issuedAt", fail);
  assertNormalizedString(value?.issuer, "selectionEntropy.issuer", fail);
  if (value?.campaignId !== manifest.selection?.campaignId) {
    fail(
      "selectionEntropy.campaignId",
      "must match the registry-assigned campaign id"
    );
  }
  if (value?.issuanceSequence !== 1) {
    fail(
      "selectionEntropy.issuanceSequence",
      "must be the first and only entropy issuance for the campaign"
    );
  }
  if (value?.precommitmentSha256
    !== manifest.selection?.precommitmentSha256) {
    fail(
      "selectionEntropy.precommitmentSha256",
      "must match the frozen selection precommitment"
    );
  }
  if (value?.entropyHex !== manifest.selection?.entropyHex) {
    fail(
      "selectionEntropy.entropyHex",
      "must match the entropy committed by the freeze manifest"
    );
  }
  if (value?.precommitPublicationReceiptSha256
    !== manifest.selection?.precommitPublicationReceiptSha256) {
    fail(
      "selectionEntropy.precommitPublicationReceiptSha256",
      "must match the signed publication receipt frozen by the manifest"
    );
  }
  if (/^0{64}$/.test(value?.entropyHex ?? "")) {
    fail("selectionEntropy.entropyHex", "must not be the all-zero value");
  }
  if (Number.isFinite(Date.parse(value?.issuedAt))
    && Number.isFinite(Date.parse(manifest.frozenAt))
    && Date.parse(value.issuedAt) > Date.parse(manifest.frozenAt)) {
    fail("selectionEntropy.issuedAt", "must not be later than frozenAt");
  }
}

function validateSelectorDependencyBundle(bytes, fail) {
  const bundle = parseCanonicalJsonArtifact(
    "selectorDependencyBundle",
    bytes,
    fail
  );
  assertExactKeys(
    bundle,
    ["protocol", "files"],
    "selectorDependencyBundle",
    fail
  );
  if (bundle?.protocol !== SELECTOR_DEPENDENCY_BUNDLE_PROTOCOL) {
    fail("selectorDependencyBundle.protocol", "unsupported protocol");
  }
  if (!Array.isArray(bundle?.files)
    || bundle.files.length !== SELECTOR_DEPENDENCY_PATHS.length) {
    fail(
      "selectorDependencyBundle.files",
      "must contain the exact selector and validator dependency closure"
    );
    return bundle;
  }
  const executingFiles = new Map([
    [
      SELECTOR_DEPENDENCY_PATHS[0],
      readFileSync(new URL(import.meta.url))
    ],
    [
      SELECTOR_DEPENDENCY_PATHS[1],
      readFileSync(
        new URL("../final-50-selector.mjs", import.meta.url)
      )
    ]
  ]);
  bundle.files.forEach((entry, index) => {
    const path = `selectorDependencyBundle.files[${index}]`;
    assertExactKeys(entry, ["path", "sha256", "bytesBase64"], path, fail);
    const expectedPath = SELECTOR_DEPENDENCY_PATHS[index];
    if (entry?.path !== expectedPath) {
      fail(`${path}.path`, `must be exactly ${expectedPath}`);
    }
    assertSha(entry?.sha256, `${path}.sha256`, fail);
    let decoded;
    try {
      decoded = strictBase64(entry?.bytesBase64);
    } catch {
      fail(`${path}.bytesBase64`, "must be canonical base64");
      return;
    }
    if (sha256Hex(decoded) !== entry?.sha256) {
      fail(`${path}.sha256`, "must bind the embedded dependency bytes");
    }
    const executingBytes = executingFiles.get(entry?.path);
    if (executingBytes === undefined
      || !Buffer.from(executingBytes).equals(decoded)) {
      fail(
        `${path}.bytesBase64`,
        "must match the dependency bytes executing this verification"
      );
    }
  });
  return bundle;
}

function validateFinal50RegistryArtifacts({
  manifest,
  artifacts,
  selectorDependencyBundle,
  authorizedRegistryFingerprint,
  authorizedRegistryRootIdentity,
  fail
}) {
  for (const [field, path] of [
    [
      "precommitPublicationReceiptBytes",
      "selection.precommitPublicationReceiptSha256"
    ],
    ["selectionEntropyBytes", "selection.selectionEntropySha256"],
    [
      "selectionIssuanceReceiptBytes",
      "selection.selectionIssuanceReceiptSha256"
    ]
  ]) {
    verifyRequiredArtifact(
      fail,
      path,
      manifest.selection?.[path.slice("selection.".length)],
      artifacts[field]
    );
  }
  if (!isFinal50ByteInput(artifacts.precommitmentArtifactBytes)) {
    fail(
      "precommitmentArtifact",
      "exact canonical precommitment artifact bytes are required"
    );
  }
  if (!SHA256.test(authorizedRegistryFingerprint ?? "")) {
    fail(
      "releaseAuthorization.statement.registryPublicKeyFingerprintSha256",
      "signed registry public-key fingerprint is required"
    );
  } else if (authorizedRegistryFingerprint
    !== manifest.selection?.registryPublicKeyFingerprintSha256) {
    fail(
      "selection.registryPublicKeyFingerprintSha256",
      "must match the signed release-authorization registry key"
    );
  }
  if (!SHA256.test(authorizedRegistryRootIdentity ?? "")) {
    fail(
      "releaseAuthorization.statement.registryRootIdentitySha256",
      "signed registry root identity is required"
    );
  } else if (authorizedRegistryRootIdentity
    !== manifest.selection?.registryRootIdentitySha256) {
    fail(
      "selection.registryRootIdentitySha256",
      "must match the signed release-authorization registry root identity"
    );
  }

  const registryPublicKey = loadFinal50RegistryPublicKey(
    artifacts.registryPublicKeySpkiBytes,
    authorizedRegistryFingerprint,
    fail
  );
  const precommitmentArtifact = parseCanonicalJsonArtifact(
    "precommitmentArtifact",
    artifacts.precommitmentArtifactBytes,
    fail
  );
  const publicationReceipt = validateFinal50SignedRegistryReceipt({
    bytes: artifacts.precommitPublicationReceiptBytes,
    path: "precommitPublicationReceipt",
    protocol: PRECOMMIT_RECEIPT_PROTOCOL,
    statementKeys: PRECOMMIT_RECEIPT_STATEMENT_KEYS,
    publicKey: registryPublicKey,
    fail
  });
  const selectionEntropy = parseCanonicalJsonArtifact(
    "selectionEntropy",
    artifacts.selectionEntropyBytes,
    fail
  );
  validateSelectionEntropy(selectionEntropy, manifest, fail);
  const issuanceReceipt = validateFinal50SignedRegistryReceipt({
    bytes: artifacts.selectionIssuanceReceiptBytes,
    path: "selectionIssuanceReceipt",
    protocol: ISSUANCE_RECEIPT_PROTOCOL,
    statementKeys: ISSUANCE_RECEIPT_STATEMENT_KEYS,
    publicKey: registryPublicKey,
    fail
  });

  validateFinal50PrecommitmentArtifact(
    precommitmentArtifact,
    selectorDependencyBundle,
    manifest,
    fail
  );
  const publication = publicationReceipt?.statement;
  const issuance = issuanceReceipt?.statement;
  const campaignId = manifest.selection?.campaignId;
  const precommitmentSha256 = manifest.selection?.precommitmentSha256;
  const registryFingerprint =
    manifest.selection?.registryPublicKeyFingerprintSha256;
  const registryRootIdentitySha256 =
    manifest.selection?.registryRootIdentitySha256;
  validateRegistryStatementIdentity(
    publication,
    "precommitPublicationReceipt.statement",
    campaignId,
    precommitmentSha256,
    registryFingerprint,
    registryRootIdentitySha256,
    fail
  );
  validateRegistryStatementIdentity(
    issuance,
    "selectionIssuanceReceipt.statement",
    campaignId,
    precommitmentSha256,
    registryFingerprint,
    registryRootIdentitySha256,
    fail
  );

  assertSha(
    publication?.precommitmentArtifactSha256,
    "precommitPublicationReceipt.statement.precommitmentArtifactSha256",
    fail
  );
  if (isFinal50ByteInput(artifacts.precommitmentArtifactBytes)
    && publication?.precommitmentArtifactSha256
      !== sha256Hex(artifacts.precommitmentArtifactBytes)) {
    fail(
      "precommitPublicationReceipt.statement.precommitmentArtifactSha256",
      "must bind the exact validated precommitment artifact bytes"
    );
  }
  assertIsoDate(
    publication?.publishedAt,
    "precommitPublicationReceipt.statement.publishedAt",
    fail
  );
  assertNormalizedString(
    publication?.publisher,
    "precommitPublicationReceipt.statement.publisher",
    fail
  );

  assertSha(
    issuance?.precommitPublicationReceiptSha256,
    "selectionIssuanceReceipt.statement.precommitPublicationReceiptSha256",
    fail
  );
  assertSha(
    issuance?.selectionEntropySha256,
    "selectionIssuanceReceipt.statement.selectionEntropySha256",
    fail
  );
  if (isFinal50ByteInput(artifacts.precommitPublicationReceiptBytes)
    && issuance?.precommitPublicationReceiptSha256
      !== sha256Hex(artifacts.precommitPublicationReceiptBytes)) {
    fail(
      "selectionIssuanceReceipt.statement.precommitPublicationReceiptSha256",
      "must bind the exact signed precommit publication receipt"
    );
  }
  if (isFinal50ByteInput(artifacts.selectionEntropyBytes)
    && issuance?.selectionEntropySha256
      !== sha256Hex(artifacts.selectionEntropyBytes)) {
    fail(
      "selectionIssuanceReceipt.statement.selectionEntropySha256",
      "must bind the exact selection entropy artifact"
    );
  }
  if (issuance?.issuanceSequence !== 1) {
    fail(
      "selectionIssuanceReceipt.statement.issuanceSequence",
      "must be the registry's first and only issuance"
    );
  }
  assertIsoDate(
    issuance?.consumedAt,
    "selectionIssuanceReceipt.statement.consumedAt",
    fail
  );

  const publishedAt = Date.parse(publication?.publishedAt ?? "");
  const issuedAt = Date.parse(selectionEntropy?.issuedAt ?? "");
  const consumedAt = Date.parse(issuance?.consumedAt ?? "");
  const frozenAt = Date.parse(manifest.frozenAt ?? "");
  if (Number.isFinite(publishedAt)
    && Number.isFinite(issuedAt)
    && publishedAt > issuedAt) {
    fail(
      "selectionEntropy.issuedAt",
      "must not precede signed precommit publication"
    );
  }
  if (Number.isFinite(issuedAt)
    && Number.isFinite(consumedAt)
    && issuedAt > consumedAt) {
    fail(
      "selectionIssuanceReceipt.statement.consumedAt",
      "must not precede entropy issuance"
    );
  }
  if (Number.isFinite(consumedAt)
    && Number.isFinite(frozenAt)
    && consumedAt > frozenAt) {
    fail(
      "selectionIssuanceReceipt.statement.consumedAt",
      "must not be later than frozenAt"
    );
  }
}

function validateFinal50PrecommitmentArtifact(
  value,
  selectorDependencyBundle,
  manifest,
  fail
) {
  assertExactKeys(value, PRECOMMIT_KEYS, "precommitmentArtifact", fail);
  if (value?.protocol !== PRECOMMIT_PROTOCOL) {
    fail("precommitmentArtifact.protocol", "unsupported protocol");
  }
  assertExactKeys(
    value?.releaseInput,
    RELEASE_INPUT_KEYS,
    "precommitmentArtifact.releaseInput",
    fail
  );
  const expectedReleaseInput = {
    campaignId: manifest.selection?.campaignId,
    launcherSha256: manifest.release?.launcherSha256,
    nodeSha256: manifest.release?.nodeSha256,
    releaseGitCommit: manifest.release?.gitCommit,
    releaseGitTree: manifest.release?.gitTree,
    buildArtifactSha256: manifest.release?.buildArtifactSha256,
    agentCompositionFingerprint:
      manifest.release?.agentCompositionFingerprint,
    parityProfile: manifest.release?.parityProfile,
    model: manifest.release?.model,
    policySha256: manifest.policy?.sha256,
    thresholds: manifest.thresholds
  };
  if (isRecord(value?.releaseInput)
    && canonicalizeFinal50Json(value.releaseInput)
      !== canonicalizeFinal50Json(expectedReleaseInput)) {
    fail(
      "precommitmentArtifact.releaseInput",
      "must match the complete frozen release input"
    );
  }
  if (value?.selectorPath !== "tools/final-50-selector.mjs") {
    fail(
      "precommitmentArtifact.selectorPath",
      "must be exactly tools/final-50-selector.mjs"
    );
  }
  for (const [field, expected] of [
    ["selectorSha256", manifest.selection?.selectorSha256],
    ["sourceLockSetSha256", manifest.selection?.sourceLockSetSha256],
    [
      "candidateManifestSha256",
      manifest.selection?.candidateManifestSha256
    ],
    ["precommitmentSha256", manifest.selection?.precommitmentSha256],
    [
      "registryPublicKeyFingerprintSha256",
      manifest.selection?.registryPublicKeyFingerprintSha256
    ],
    [
      "registryRootIdentitySha256",
      manifest.selection?.registryRootIdentitySha256
    ],
    [
      "releaseAuthorizationSha256",
      manifest.selection?.releaseAuthorizationSha256
    ],
    [
      "releaseAuthorizationAuthorityFingerprintSha256",
      manifest.selection
        ?.releaseAuthorizationAuthorityFingerprintSha256
    ]
  ]) {
    assertSha(
      value?.[field],
      `precommitmentArtifact.${field}`,
      fail
    );
    if (value?.[field] !== expected) {
      fail(
        `precommitmentArtifact.${field}`,
        `must match selection.${field}`
      );
    }
  }
  if (value?.entropyTrustBoundary !== ENTROPY_TRUST_BOUNDARY) {
    fail(
      "precommitmentArtifact.entropyTrustBoundary",
      `must be exactly ${ENTROPY_TRUST_BOUNDARY}`
    );
  }
  if (isRecord(selectorDependencyBundle)
    && canonicalizeFinal50Json(value?.selectorDependencyClosure)
      !== canonicalizeFinal50Json(selectorDependencyBundle)) {
    fail(
      "precommitmentArtifact.selectorDependencyClosure",
      "must contain the exact validated selector dependency bundle"
    );
  }
  const recomputed = deriveFinal50Precommitment(manifest);
  if (value?.precommitmentSha256 !== recomputed) {
    fail(
      "precommitmentArtifact.precommitmentSha256",
      "does not recompute from the frozen release input"
    );
  }
}

function validateRegistryStatementIdentity(
  statement,
  path,
  campaignId,
  precommitmentSha256,
  registryFingerprint,
  registryRootIdentitySha256,
  fail
) {
  assertNormalizedString(statement?.campaignId, `${path}.campaignId`, fail);
  assertSha(
    statement?.precommitmentSha256,
    `${path}.precommitmentSha256`,
    fail
  );
  assertSha(
    statement?.registryKeyFingerprintSha256,
    `${path}.registryKeyFingerprintSha256`,
    fail
  );
  assertSha(
    statement?.registryRootIdentitySha256,
    `${path}.registryRootIdentitySha256`,
    fail
  );
  if (statement?.campaignId !== campaignId) {
    fail(`${path}.campaignId`, "must match the trusted campaign");
  }
  if (statement?.precommitmentSha256 !== precommitmentSha256) {
    fail(
      `${path}.precommitmentSha256`,
      "must match the exact phase-one precommitment"
    );
  }
  if (statement?.registryKeyFingerprintSha256 !== registryFingerprint) {
    fail(
      `${path}.registryKeyFingerprintSha256`,
      "must match the externally trusted registry key fingerprint"
    );
  }
  if (statement?.registryRootIdentitySha256 !== registryRootIdentitySha256) {
    fail(
      `${path}.registryRootIdentitySha256`,
      "must match the signed registry root identity"
    );
  }
}

function validateFinal50ReleaseAuthorizationArtifacts(input, fail) {
  assertExactKeys(
    input,
    [
      "releaseAuthorizationBytes",
      "releaseAuthorizationAuthoritySpkiBytes",
      "trustedReleaseAuthorizationAuthorityFingerprintSha256"
    ],
    "releaseAuthorizationInput",
    fail
  );
  const authorizationBytes = input?.releaseAuthorizationBytes;
  const authoritySpkiBytes =
    input?.releaseAuthorizationAuthoritySpkiBytes;
  const trustedAuthorityFingerprint =
    input?.trustedReleaseAuthorizationAuthorityFingerprintSha256;
  if (!isFinal50ByteInput(authorizationBytes)) {
    fail(
      "releaseAuthorizationBytes",
      "exact canonical signed release-authorization bytes are required"
    );
  } else if (authorizationBytes.byteLength
    > MAX_RELEASE_AUTHORIZATION_BYTES) {
    fail(
      "releaseAuthorizationBytes",
      `must not exceed ${MAX_RELEASE_AUTHORIZATION_BYTES} bytes (64 KiB)`
    );
  }
  if (!isFinal50ByteInput(authoritySpkiBytes)) {
    fail(
      "releaseAuthorizationAuthoritySpkiBytes",
      "canonical DER SPKI release-authority bytes are required"
    );
  }
  assertSha(
    trustedAuthorityFingerprint,
    "trustedReleaseAuthorizationAuthorityFingerprintSha256",
    fail
  );

  const authorization = isFinal50ByteInput(authorizationBytes)
    && authorizationBytes.byteLength <= MAX_RELEASE_AUTHORIZATION_BYTES
    ? parseCanonicalJsonArtifact(
      "releaseAuthorizationBytes",
      authorizationBytes,
      fail
    )
    : undefined;
  assertReleaseAuthorizationStructure(authorization, fail);
  const authorityKey = loadFinal50Ed25519PublicKey({
    bytes: authoritySpkiBytes,
    bytesPath: "releaseAuthorizationAuthoritySpkiBytes",
    trustedFingerprint: trustedAuthorityFingerprint,
    trustedPath:
      "trustedReleaseAuthorizationAuthorityFingerprintSha256",
    fail
  });
  const statement = authorization?.statement;
  if (statement?.authorityKeyFingerprintSha256
    !== trustedAuthorityFingerprint) {
    fail(
      "releaseAuthorization.statement.authorityKeyFingerprintSha256",
      "must match the externally pinned release-authority fingerprint"
    );
  }

  let signature;
  try {
    signature = strictBase64(authorization?.signature);
  } catch {
    fail(
      "releaseAuthorization.signature",
      "must be canonical base64"
    );
  }
  if (signature !== undefined && signature.byteLength !== 64) {
    fail(
      "releaseAuthorization.signature",
      "must be a 64-byte Ed25519 signature"
    );
  }
  if (authorityKey !== undefined
    && signature?.byteLength === 64
    && isRecord(statement)) {
    let valid = false;
    try {
      valid = verifySignature(
        null,
        Buffer.from(canonicalizeFinal50Json({
          protocol: authorization.protocol,
          statement
        }), "utf8"),
        authorityKey,
        signature
      );
    } catch {
      valid = false;
    }
    if (!valid) {
      fail(
        "releaseAuthorization.signature",
        "Ed25519 signature is invalid for the externally pinned release authority"
      );
    }
  }
  return {
    authorization: structuredClone(authorization),
    statement: structuredClone(statement),
    releaseAuthorizationSha256: isFinal50ByteInput(authorizationBytes)
      && authorizationBytes.byteLength <= MAX_RELEASE_AUTHORIZATION_BYTES
      ? sha256Hex(authorizationBytes)
      : undefined,
    authorityKeyFingerprintSha256: trustedAuthorityFingerprint
  };
}

function assertReleaseAuthorizationStructure(value, fail) {
  assertExactKeys(
    value,
    RELEASE_AUTHORIZATION_KEYS,
    "releaseAuthorization",
    fail
  );
  if (value?.protocol !== FINAL50_RELEASE_AUTHORIZATION_PROTOCOL) {
    fail("releaseAuthorization.protocol", "unsupported protocol");
  }
  assertReleaseAuthorizationStatement(
    value?.statement,
    "releaseAuthorization.statement",
    fail
  );
}

function assertReleaseAuthorizationStatement(value, path, fail) {
  assertExactKeys(
    value,
    RELEASE_AUTHORIZATION_STATEMENT_KEYS,
    path,
    fail
  );
  assertNormalizedString(value?.campaignId, `${path}.campaignId`, fail);
  if (typeof value?.campaignId === "string"
    && value.campaignId.length > MAX_CAMPAIGN_ID_CHARACTERS) {
    fail(
      `${path}.campaignId`,
      `must not exceed ${MAX_CAMPAIGN_ID_CHARACTERS} characters`
    );
  }
  for (const field of ["releaseGitCommit", "releaseGitTree"]) {
    if (!GIT_OBJECT_ID.test(value?.[field] ?? "")) {
      fail(`${path}.${field}`, "must be a Git object id");
    }
  }
  if (typeof value?.releaseGitCommit === "string"
    && typeof value?.releaseGitTree === "string"
    && value.releaseGitCommit.length !== value.releaseGitTree.length) {
    fail(
      `${path}.releaseGitTree`,
      "must use the same object-id width as releaseGitCommit"
    );
  }
  for (const field of [
    "launcherSha256",
    "nodeSha256",
    "selectorSha256",
    "sourceLockSetSha256",
    "registryPublicKeyFingerprintSha256",
    "registryRootIdentitySha256",
    "policySha256",
    "buildArtifactSha256",
    "modelConfigSha256",
    "compositionSha256",
    "toolInventorySha256",
    "authorityKeyFingerprintSha256"
  ]) {
    assertSha(value?.[field], `${path}.${field}`, fail);
  }
  assertIsoDate(value?.authorizedAt, `${path}.authorizedAt`, fail);
}

function loadFinal50Ed25519PublicKey({
  bytes,
  bytesPath,
  trustedFingerprint,
  trustedPath,
  fail
}) {
  if (!isFinal50ByteInput(bytes)) return undefined;
  if (SHA256.test(trustedFingerprint ?? "")
    && sha256Hex(bytes) !== trustedFingerprint) {
    fail(
      bytesPath,
      `must match ${trustedPath}`
    );
  }
  try {
    const key = createPublicKey({
      key: Buffer.from(bytes),
      format: "der",
      type: "spki"
    });
    const canonical = key.export({ format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519"
      || !Buffer.from(canonical).equals(Buffer.from(bytes))) {
      throw new Error("invalid Ed25519 SPKI");
    }
    return key;
  } catch {
    fail(
      bytesPath,
      "must be canonical DER SPKI for an Ed25519 public key"
    );
    return undefined;
  }
}

function loadFinal50RegistryPublicKey(bytes, trusted, fail) {
  if (!isFinal50ByteInput(bytes)) {
    fail(
      "registryPublicKeySpkiBytes",
      "canonical DER SPKI registry public-key bytes are required"
    );
    return undefined;
  }
  if (SHA256.test(trusted ?? "") && sha256Hex(bytes) !== trusted) {
    fail(
      "registryPublicKeySpkiBytes",
      "must match the externally trusted registry key fingerprint"
    );
  }
  try {
    const key = createPublicKey({
      key: Buffer.from(bytes),
      format: "der",
      type: "spki"
    });
    const canonical = key.export({ format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519"
      || !Buffer.from(canonical).equals(Buffer.from(bytes))) {
      throw new Error("invalid registry key");
    }
    return key;
  } catch {
    fail(
      "registryPublicKeySpkiBytes",
      "must be canonical DER SPKI for an Ed25519 public key"
    );
    return undefined;
  }
}

function validateFinal50SignedRegistryReceipt({
  bytes,
  path,
  protocol,
  statementKeys,
  publicKey,
  fail
}) {
  const receipt = parseCanonicalJsonArtifact(path, bytes, fail);
  assertExactKeys(receipt, RECEIPT_KEYS, path, fail);
  if (receipt?.protocol !== protocol) {
    fail(`${path}.protocol`, "unsupported protocol");
  }
  assertExactKeys(
    receipt?.statement,
    statementKeys,
    `${path}.statement`,
    fail
  );
  let signature;
  try {
    signature = strictBase64(receipt?.signature);
  } catch {
    fail(`${path}.signature`, "must be canonical base64");
    return receipt;
  }
  if (signature.byteLength !== 64) {
    fail(`${path}.signature`, "must be a 64-byte Ed25519 signature");
    return receipt;
  }
  if (publicKey !== undefined && isRecord(receipt?.statement)) {
    let valid = false;
    try {
      valid = verifySignature(
        null,
        Buffer.from(canonicalizeFinal50Json({
          protocol: receipt.protocol,
          statement: receipt.statement
        }), "utf8"),
        publicKey,
        signature
      );
    } catch {
      valid = false;
    }
    if (!valid) {
      fail(
        `${path}.signature`,
        "Ed25519 signature is invalid for the trusted registry key"
      );
    }
  }
  return receipt;
}

function validateFinal50SelectionInputsInternal(artifacts, fail) {
  assertKnownFinal50ArtifactFields(artifacts, fail);
  if (!isFinal50ByteInput(artifacts.candidateManifestBytes)) {
    fail(
      "candidateManifest",
      "canonical candidate-manifest bytes are required"
    );
  }
  if (!isFinal50ByteInput(artifacts.sourceLockSetBytes)) {
    fail("sourceLockSet", "canonical source-lock-set bytes are required");
  }
  if (!SHA256.test(artifacts.trustedSourceLockSetSha256 ?? "")) {
    fail(
      "artifacts.trustedSourceLockSetSha256",
      "trusted source-lock-set digest is required from verifier configuration"
    );
  } else {
    verifyRequiredArtifact(
      fail,
      "artifacts.trustedSourceLockSetSha256",
      artifacts.trustedSourceLockSetSha256,
      artifacts.sourceLockSetBytes
    );
  }

  const candidateManifest = parseCanonicalJsonArtifact(
    "candidateManifest",
    artifacts.candidateManifestBytes,
    fail
  );
  const sourceLockSet = parseCanonicalJsonArtifact(
    "sourceLockSet",
    artifacts.sourceLockSetBytes,
    fail
  );
  const sourceLocks = validateSourceLockSet(sourceLockSet, artifacts, fail);
  assertSourceArtifactMaps(artifacts, fail);
  assertExactArtifactMap(
    artifacts.evaluatorImplementationBytes,
    FINAL50_EVALUATOR_IMPLEMENTATIONS,
    "artifacts.evaluatorImplementationBytes",
    fail
  );
  assertTaskArtifactMaps(candidateManifest, artifacts, fail);
  validateCandidateManifest(candidateManifest, sourceLocks, artifacts, fail);
  return { candidateManifest, sourceLockSet, sourceLocks };
}

function validateSourceLockSet(value, artifacts, fail) {
  const locks = new Map();
  assertExactKeys(value, ["protocol", "sources"], "sourceLockSet", fail);
  if (value?.protocol !== "omega-final-50-source-lock-set/v1") {
    fail("sourceLockSet.protocol", "unsupported protocol");
  }
  if (!Array.isArray(value?.sources) || value.sources.length !== 10) {
    fail("sourceLockSet.sources", "must contain exactly ten source locks");
    return locks;
  }
  value.sources.forEach((entry, index) => {
    const path = `sourceLockSet.sources[${index}]`;
    assertExactKeys(
      entry,
      ["source", "sourceRevision", "sourceLockSha256"],
      path,
      fail
    );
    if (entry?.source !== FINAL50_SOURCES[index]) {
      fail(`${path}.source`, "must use fixed portfolio order");
    }
    assertNormalizedString(entry?.sourceRevision, `${path}.sourceRevision`, fail);
    assertSha(entry?.sourceLockSha256, `${path}.sourceLockSha256`, fail);
    if (locks.has(entry?.source)) {
      fail(`${path}.source`, "source must be unique");
      return;
    }

    const sourceLockBytes = artifacts.sourceLockBytes?.[entry?.source];
    verifyRequiredArtifact(
      fail,
      `${path}.sourceLockSha256`,
      entry?.sourceLockSha256,
      sourceLockBytes
    );
    const sourceLock = parseCanonicalJsonArtifact(
      `sourceLock.${entry?.source}`,
      sourceLockBytes,
      fail
    );
    assertExactKeys(
      sourceLock,
      SOURCE_LOCK_KEYS,
      `sourceLock.${entry?.source}`,
      fail
    );
    if (sourceLock?.protocol !== "omega-final-50-source-lock/v1") {
      fail(`sourceLock.${entry?.source}.protocol`, "unsupported protocol");
    }
    if (sourceLock?.source !== entry?.source
      || sourceLock?.sourceRevision !== entry?.sourceRevision) {
      fail(
        `sourceLock.${entry?.source}`,
        "source identity must match the source-lock set"
      );
    }
    for (const [field, artifactMap] of [
      ["officialSnapshotSha256", "officialSourceSnapshotBytes"],
      ["eligibilityExtractorSha256", "eligibilityExtractorBytes"],
      ["readinessSnapshotSha256", "readinessSnapshotBytes"],
      ["quarantineLedgerSha256", "quarantineLedgerBytes"],
      ["priorAttemptLedgerSha256", "priorAttemptLedgerBytes"]
    ]) {
      assertSha(
        sourceLock?.[field],
        `sourceLock.${entry?.source}.${field}`,
        fail
      );
      verifyRequiredArtifact(
        fail,
        `sourceLock.${entry?.source}.${field}`,
        sourceLock?.[field],
        artifacts[artifactMap]?.[entry?.source]
      );
    }
    const eligible = Array.isArray(sourceLock?.eligibleTaskMaterialSha256)
      ? sourceLock.eligibleTaskMaterialSha256
      : [];
    if (eligible.length < 5) {
      fail(
        `sourceLock.${entry?.source}.eligibleTaskMaterialSha256`,
        "must contain at least five eligible task-material digests"
      );
    }
    let previousMaterial = "";
    eligible.forEach((material, materialIndex) => {
      const materialPath =
        `sourceLock.${entry?.source}.eligibleTaskMaterialSha256[${materialIndex}]`;
      assertSha(material, materialPath, fail);
      if (material <= previousMaterial) {
        fail(
          materialPath,
          "eligible task-material digests must be sorted and unique"
        );
      }
      previousMaterial = material;
    });
    locks.set(entry?.source, {
      ...entry,
      eligibleTaskMaterialSha256: eligible
    });
  });
  return locks;
}

function validateReviewerAuthorization(value, fail) {
  const reviewers = new Map();
  assertExactKeys(
    value,
    ["protocol", "reviewers"],
    "reviewerAuthorization",
    fail
  );
  if (value?.protocol !== "omega-final-50-reviewer-authorization/v1") {
    fail("reviewerAuthorization.protocol", "unsupported protocol");
  }
  if (!Array.isArray(value?.reviewers) || value.reviewers.length < 2) {
    fail("reviewerAuthorization.reviewers", "must authorize at least two reviewers");
    return reviewers;
  }
  let previousSortKey = "";
  value.reviewers.forEach((entry, index) => {
    const path = `reviewerAuthorization.reviewers[${index}]`;
    assertExactKeys(
      entry,
      ["reviewer", "reviewerKeyId", "publicKeySha256"],
      path,
      fail
    );
    assertNormalizedString(entry?.reviewer, `${path}.reviewer`, fail);
    assertNormalizedString(entry?.reviewerKeyId, `${path}.reviewerKeyId`, fail);
    assertSha(entry?.publicKeySha256, `${path}.publicKeySha256`, fail);
    const sortKey = `${entry?.reviewer}\0${entry?.reviewerKeyId}`;
    if (sortKey <= previousSortKey) {
      fail(path, "reviewer authorization records must be sorted and unique");
    }
    previousSortKey = sortKey;
    reviewers.set(`${entry?.reviewer}\0${entry?.reviewerKeyId}`, entry);
  });
  return reviewers;
}

function validateCandidateManifest(value, sourceLocks, artifacts, fail) {
  assertExactKeys(value, ["protocol", "candidates"], "candidateManifest", fail);
  if (value?.protocol !== "omega-final-50-candidate-manifest/v1") {
    fail("candidateManifest.protocol", "unsupported protocol");
  }
  if (!Array.isArray(value?.candidates)) {
    fail("candidateManifest.candidates", "must be an array");
    return;
  }
  const identities = new Set();
  const taskIds = new Set();
  const materials = new Set();
  const sourceCounts = new Map(FINAL50_SOURCES.map((source) => [source, 0]));
  const sourceMaterials = new Map(
    FINAL50_SOURCES.map((source) => [source, []])
  );
  let previousSortKey = "";
  value.candidates.forEach((candidate, index) => {
    const path = `candidateManifest.candidates[${index}]`;
    assertExactKeys(candidate, CANDIDATE_KEYS, path, fail);
    const rule = FINAL50_SOURCE_RULES[candidate?.source];
    if (rule === undefined) {
      fail(`${path}.source`, "unknown source");
      return;
    }
    sourceCounts.set(candidate.source, sourceCounts.get(candidate.source) + 1);
    sourceMaterials.get(candidate.source).push(candidate.taskMaterialSha256);
    const sortKey = `${candidate.source}\0${candidate.sourceTaskId}\0${candidate.taskMaterialSha256}`;
    if (sortKey <= previousSortKey) {
      fail(path, "candidate records must use canonical source/task/material order");
    }
    previousSortKey = sortKey;
    assertUnique(taskIds, candidate.taskId, `${path}.taskId`, fail);
    assertUnique(
      identities,
      `${candidate.source}\0${candidate.sourceTaskId}`,
      `${path}.sourceTaskId`,
      fail
    );
    assertUnique(
      materials,
      candidate.taskMaterialSha256,
      `${path}.taskMaterialSha256`,
      fail
    );
    for (const field of [
      "taskId",
      "sourceTaskId",
      "sourceRevision"
    ]) {
      assertNormalizedString(candidate?.[field], `${path}.${field}`, fail);
    }
    assertSha(
      candidate?.sourceLockSha256,
      `${path}.sourceLockSha256`,
      fail
    );
    assertSha(
      candidate?.taskMaterialSha256,
      `${path}.taskMaterialSha256`,
      fail
    );
    assertSha(candidate?.promptSha256, `${path}.promptSha256`, fail);
    if (candidate?.jobType !== rule.jobType) {
      fail(`${path}.jobType`, `must be ${rule.jobType}`);
    }
    const lock = sourceLocks.get(candidate.source);
    if (lock === undefined
      || lock.sourceRevision !== candidate.sourceRevision
      || lock.sourceLockSha256 !== candidate.sourceLockSha256) {
      fail(path, "candidate source identity does not match the source-lock set");
    }
    assertEvaluator(candidate?.evaluator, rule, `${path}.evaluator`, artifacts, fail);
    assertDiversityObject(candidate?.diversityKeys, `${path}.diversityKeys`, fail);
    assertJobVariantSignature(
      candidate?.diversityKeys?.jobVariantSignature,
      `${path}.diversityKeys.jobVariantSignature`,
      fail
    );
    assertExactKeys(
      candidate?.diversityKeys,
      FINAL50_SOURCE_DIVERSITY_KEYS[candidate.source],
      `${path}.diversityKeys`,
      fail
    );
    if (!Number.isInteger(candidate?.benchmarkTimeoutMs)
      || candidate.benchmarkTimeoutMs < 1) {
      fail(`${path}.benchmarkTimeoutMs`, "must be a positive integer");
    }
    validateTaskMaterialArtifact(candidate, artifacts, path, fail);
  });
  for (const source of FINAL50_SOURCES) {
    if ((sourceCounts.get(source) ?? 0) < 5) {
      fail(`candidateManifest.${source}`, "must contain at least five candidates");
    }
    const observedMaterials = [...(sourceMaterials.get(source) ?? [])].sort();
    const eligibleMaterials =
      sourceLocks.get(source)?.eligibleTaskMaterialSha256 ?? [];
    if (canonicalizeFinal50Json(observedMaterials)
      !== canonicalizeFinal50Json(eligibleMaterials)) {
      fail(
        `candidateManifest.${source}`,
        "must contain exactly the task materials authorized by the source lock"
      );
    }
  }
}

function validateTaskMaterialArtifact(candidate, artifacts, candidatePath, fail) {
  const artifactKey = `${candidate?.source}\0${candidate?.sourceTaskId}`;
  const path = `${candidatePath}.taskMaterial`;
  const taskMaterialBytes = artifacts.taskMaterialBytes?.[artifactKey];
  verifyRequiredArtifact(
    fail,
    `${candidatePath}.taskMaterialSha256`,
    candidate?.taskMaterialSha256,
    taskMaterialBytes
  );
  const taskMaterial = parseCanonicalJsonArtifact(
    `taskMaterial.${artifactKey}`,
    taskMaterialBytes,
    fail
  );
  assertExactKeys(taskMaterial, TASK_MATERIAL_KEYS, path, fail);
  if (taskMaterial?.protocol !== "omega-final-50-task-material/v1") {
    fail(`${path}.protocol`, "unsupported protocol");
  }
  for (const field of [
    "taskId",
    "sourceTaskId",
    "source",
    "sourceRevision",
    "jobType",
    "promptSha256",
    "diversityKeys",
    "evaluator",
    "benchmarkTimeoutMs"
  ]) {
    if (canonicalizeFinal50Json(taskMaterial?.[field])
      !== canonicalizeFinal50Json(candidate?.[field])) {
      fail(`${path}.${field}`, "must match the candidate manifest");
    }
  }
  assertSha(taskMaterial?.payloadSha256, `${path}.payloadSha256`, fail);
  verifyRequiredArtifact(
    fail,
    `${candidatePath}.promptSha256`,
    candidate?.promptSha256,
    artifacts.promptBytes?.[artifactKey]
  );
  verifyRequiredArtifact(
    fail,
    `${path}.payloadSha256`,
    taskMaterial?.payloadSha256,
    artifacts.taskPayloadBytes?.[artifactKey]
  );
}

function assertFrozenTasks(manifest, selected, derivedSeed, fail) {
  const tasks = Array.isArray(manifest.tasks) ? manifest.tasks : [];
  if (tasks.length !== 50) {
    fail("tasks", "must contain exactly 50 tasks");
  }
  if (selected.length !== 50) {
    fail("tasks", "selector did not produce exactly 50 tasks");
  }
  const surfaceCounts = new Map(Object.keys(SURFACE_TOTALS).map((surface) => [surface, 0]));
  const sandboxIdentities = new Set();
  const signatures = new Set();

  selected.forEach((entry, index) => {
    const task = tasks[index];
    const path = `tasks[${index}]`;
    const candidate = entry.candidate;
    assertExactKeys(task, TASK_KEYS, path, fail);
    if (!isRecord(task)) return;
    if (task.ordinal !== index + 1) {
      fail(`${path}.ordinal`, "must match fixed selector order");
    }
    for (const field of [
      "taskId",
      "sourceTaskId",
      "source",
      "jobType",
      "sourceRevision",
      "sourceLockSha256",
      "taskMaterialSha256",
      "diversityKeys",
      "evaluator",
      "benchmarkTimeoutMs"
    ]) {
      if (canonicalizeFinal50Json(task[field])
        !== canonicalizeFinal50Json(candidate[field])) {
        fail(`${path}.${field}`, "must match the selected candidate");
      }
    }
    if (task.candidateRankSha256 !== entry.rank) {
      fail(`${path}.candidateRankSha256`, "candidate rank does not recompute");
    }
    if (task.jobSignature !== entry.signature) {
      fail(`${path}.jobSignature`, "job signature does not recompute");
    }
    assertUnique(signatures, task.jobSignature, `${path}.jobSignature`, fail);
    if (task.scoredAttempts !== 1) {
      fail(`${path}.scoredAttempts`, "must be one");
    }

    const sourceOffset = index % 5;
    const expectedSurface = final50SurfacePlan(
      task.source,
      derivedSeed
    )[sourceOffset];
    if (task.surface !== expectedSurface) {
      fail(`${path}.surface`, `deterministic assignment must be ${expectedSurface}`);
    }
    if (surfaceCounts.has(task.surface)) {
      surfaceCounts.set(task.surface, surfaceCounts.get(task.surface) + 1);
    } else {
      fail(`${path}.surface`, "unknown surface");
    }
    assertSurfaceParity(
      task.surfaceParity,
      candidate,
      manifest.release,
      path,
      fail
    );
    assertUnique(
      sandboxIdentities,
      task.surfaceParity?.sandboxIdentitySha256,
      `${path}.surfaceParity.sandboxIdentitySha256`,
      fail
    );
  });

  for (const source of FINAL50_SOURCES) {
    if (manifest.sourceTotals?.[source] !== 5) {
      fail(`sourceTotals.${source}`, "must be five");
    }
  }
  for (const [surface, expected] of Object.entries(SURFACE_TOTALS)) {
    if (manifest.surfaceTotals?.[surface] !== expected) {
      fail(`surfaceTotals.${surface}`, `declared total must be ${expected}`);
    }
    if (surfaceCounts.get(surface) !== expected) {
      fail(`surfaceTotals.${surface}`, `task-derived total must be ${expected}`);
    }
  }
}

function assertSurfaceParity(parity, candidate, release, taskPath, fail) {
  const path = `${taskPath}.surfaceParity`;
  assertExactKeys(parity, PARITY_KEYS, path, fail);
  const expected = {
    profileId: release.parityProfile?.profileId,
    controllerReceiptProtocol: release.parityProfile?.controllerReceiptProtocol,
    compositionFingerprint: release.agentCompositionFingerprint,
    promptSha256: candidate.promptSha256,
    toolInventorySha256: release.parityProfile?.toolInventorySha256,
    approvalMode: release.parityProfile?.approvalMode,
    durabilityBackend: release.parityProfile?.durabilityBackend,
    rsiEnabled: false
  };
  for (const [field, value] of Object.entries(expected)) {
    if (parity?.[field] !== value) {
      fail(`${path}.${field}`, "must match the frozen release parity profile");
    }
  }
  assertSha(
    parity?.sandboxIdentitySha256,
    `${path}.sandboxIdentitySha256`,
    fail
  );
}

function assertEvaluator(evaluator, rule, path, artifacts, fail) {
  assertExactKeys(evaluator, EVALUATOR_KEYS, path, fail);
  if (evaluator?.implementation !== rule.evaluator) {
    fail(`${path}.implementation`, `must be ${rule.evaluator}`);
  }
  assertNormalizedString(evaluator?.kind, `${path}.kind`, fail);
  assertSha(
    evaluator?.implementationSha256,
    `${path}.implementationSha256`,
    fail
  );
  if (!FINAL50_EVALUATOR_AUTHORITIES.includes(evaluator?.authority)) {
    fail(`${path}.authority`, "unsupported evaluator authority");
  }
  if (evaluator?.privateMaterialIsolated !== true) {
    fail(`${path}.privateMaterialIsolated`, "must be true");
  }
  verifyRequiredArtifact(
    fail,
    `${path}.implementationSha256`,
    evaluator?.implementationSha256,
    artifacts.evaluatorImplementationBytes?.[evaluator?.implementation]
  );
}

function assertApprovalPayloadDigest(manifest, fail) {
  const expectedDigest = deriveFinal50ApprovalPayloadSha256(manifest);
  if (manifest.selection?.approvalPayloadSha256 !== expectedDigest) {
    fail(
      "selection.approvalPayloadSha256",
      "approval payload digest does not recompute with the two normative omissions"
    );
  }
  return expectedDigest;
}

function assertUnsignedApprovals(
  manifest,
  _authorizedReviewers,
  _expectedDigest,
  fail
) {
  if (!Array.isArray(manifest.approvals) || manifest.approvals.length !== 0) {
    fail("approvals", "unsigned freeze manifest approvals must be exactly empty");
  }
}

function assertSignedApprovals(
  manifest,
  authorizedReviewers,
  expectedDigest,
  fail
) {
  const approvals = Array.isArray(manifest.approvals) ? manifest.approvals : [];
  const authorized = [...authorizedReviewers.values()];
  if (authorized.length < 2) {
    fail("reviewerAuthorization.reviewers", "must authorize at least two reviewers");
  }
  if (approvals.length !== authorized.length) {
    fail(
      "approvals",
      "must include exactly every independently authorized reviewer"
    );
  }
  const reviewers = new Set();
  const keyIds = new Set();
  const keys = new Set();
  let previousSortKey = "";
  approvals.forEach((approval, index) => {
    const path = `approvals[${index}]`;
    assertExactKeys(
      approval,
      [
        "reviewer",
        "reviewerKeyId",
        "signatureAlgorithm",
        "publicKeySpkiDerBase64",
        "publicKeySha256",
        "approvalPayloadSha256",
        "signatureBase64",
        "signedAt"
      ],
      path,
      fail
    );
    assertNormalizedString(approval?.reviewer, `${path}.reviewer`, fail);
    assertNormalizedString(approval?.reviewerKeyId, `${path}.reviewerKeyId`, fail);
    assertUnique(reviewers, approval?.reviewer, `${path}.reviewer`, fail);
    assertUnique(keyIds, approval?.reviewerKeyId, `${path}.reviewerKeyId`, fail);
    assertUnique(keys, approval?.publicKeySha256, `${path}.publicKeySha256`, fail);
    const sortKey = [
      approval?.reviewer,
      approval?.reviewerKeyId,
      approval?.publicKeySha256
    ].join("\0");
    if (sortKey <= previousSortKey) {
      fail(path, "approvals must use canonical reviewer/key/fingerprint order");
    }
    previousSortKey = sortKey;
    const expectedAuthorization = authorized[index];
    if (approval?.reviewer !== expectedAuthorization?.reviewer
      || approval?.reviewerKeyId !== expectedAuthorization?.reviewerKeyId
      || approval?.publicKeySha256 !== expectedAuthorization?.publicKeySha256) {
      fail(
        path,
        "must match the canonical reviewer authorization order"
      );
    }
    assertIsoDate(approval?.signedAt, `${path}.signedAt`, fail);
    if (approval?.approvalPayloadSha256 !== expectedDigest) {
      fail(`${path}.approvalPayloadSha256`, "must match the recomputed approval payload");
    }
    const authorization = authorizedReviewers.get(
      `${approval?.reviewer}\0${approval?.reviewerKeyId}`
    );
    if (authorization?.publicKeySha256 !== approval?.publicKeySha256) {
      fail(path, "reviewer identity and key are not independently authorized");
    }
    if (approval?.signatureAlgorithm !== "ed25519") {
      fail(`${path}.signatureAlgorithm`, "must be ed25519");
      return;
    }
    try {
      const publicKeyDer = strictBase64(approval.publicKeySpkiDerBase64);
      if (sha256Hex(publicKeyDer) !== approval.publicKeySha256) {
        fail(`${path}.publicKeySha256`, "public key fingerprint mismatch");
        return;
      }
      const publicKey = createPublicKey({
        key: publicKeyDer,
        format: "der",
        type: "spki"
      });
      if (publicKey.asymmetricKeyType !== "ed25519") {
        fail(`${path}.publicKeySpkiDerBase64`, "public key must be Ed25519");
        return;
      }
      const signature = strictBase64(approval.signatureBase64);
      if (!verifySignature(
        null,
        final50ApprovalMessage(approval),
        publicKey,
        signature
      )) {
        fail(`${path}.signatureBase64`, "signature verification failed");
      }
    } catch {
      fail(path, "approval key or signature encoding is invalid");
    }
  });
}

function assertNoArtificialLimits(manifest, fail) {
  for (const field of [
    "tokenCap",
    "costCapUsd",
    "turnCap",
    "providerOperationCap",
    "terminalOperationCap",
    "continuationCap"
  ]) {
    if (manifest.limits?.[field] !== null) {
      fail(`limits.${field}`, "must be null");
    }
  }
  if (manifest.limits?.benchmarkNativeTimeouts !== true) {
    fail("limits.benchmarkNativeTimeouts", "must be true");
  }
}

function assertCampaignPolicy(manifest, fail) {
  const expected = {
    attemptsPerTask: 1,
    modelFallbackAllowed: false,
    crossTaskMemoryPromotion: false,
    onlineAgentMutation: false,
    freshTaskState: true,
    privateGraderIsolation: true
  };
  for (const [field, value] of Object.entries(expected)) {
    if (manifest.campaign?.[field] !== value) {
      fail(`campaign.${field}`, `must equal ${JSON.stringify(value)}`);
    }
  }
}

function assertThresholds(manifest, fail) {
  if (!Number.isInteger(manifest.thresholds?.minimumHeadlinePasses)
    || manifest.thresholds.minimumHeadlinePasses < 40
    || manifest.thresholds.minimumHeadlinePasses > 50) {
    fail("thresholds.minimumHeadlinePasses", "must be an integer from 40 through 50");
  }
  if (!Number.isInteger(manifest.thresholds?.minimumPassesPerSource)
    || manifest.thresholds.minimumPassesPerSource < 3
    || manifest.thresholds.minimumPassesPerSource > 5) {
    fail("thresholds.minimumPassesPerSource", "must be an integer from 3 through 5");
  }
  if (!Number.isFinite(manifest.thresholds?.minimumPassRatePerSurface)
    || manifest.thresholds.minimumPassRatePerSurface < 0.75
    || manifest.thresholds.minimumPassRatePerSurface > 1) {
    fail("thresholds.minimumPassRatePerSurface", "must be from 0.75 through 1");
  }
  if (manifest.thresholds?.maximumIntegrityViolations !== 0) {
    fail("thresholds.maximumIntegrityViolations", "must be zero");
  }
}

function assertDiversityObject(value, path, fail) {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    fail(path, "must be a non-empty object");
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (!NORMALIZED_TOKEN.test(key)) {
      fail(`${path}.${key}`, "key must be normalized");
    }
    if (typeof item === "string") {
      if (item.length === 0 || item !== item.trim()) {
        fail(`${path}.${key}`, "string value must be non-empty and trimmed");
      }
    } else if (typeof item === "number") {
      if (!Number.isFinite(item) || Object.is(item, -0)) {
        fail(`${path}.${key}`, "number value must be finite and not negative zero");
      }
    } else if (typeof item !== "boolean") {
      fail(`${path}.${key}`, "value must be a string, number, or boolean");
    }
  }
}

function assertJobVariantSignature(value, path, fail) {
  if (typeof value !== "string"
    || !SEMANTIC_VARIANT_TOKEN.test(value)) {
    fail(
      path,
      "must be a strict lowercase canonical normalized cross-source semantic fingerprint"
    );
  }
}

function diversityErrors(source, tasks, path) {
  const errors = [];
  const fail = (field, message) => errors.push({
    path: `${path}.${field}`,
    message
  });
  const values = (key) => tasks.map((task) => task.diversityKeys?.[key]);
  const distinct = (key) => new Set(values(key)).size;
  const requireStrings = (key) => {
    if (!values(key).every((value) =>
      typeof value === "string"
      && value.length > 0
      && value === value.trim()
    )) {
      fail(key, "requires normalized non-empty source strings");
    }
  };
  requireStrings("jobVariantSignature");
  if (distinct("jobVariantSignature") !== 5) {
    fail("jobVariantSignature", "requires five distinct semantic job variants");
  }

  switch (source) {
    case "terminal-bench-2.1":
      requireStrings("categoryTagSignature");
      if (distinct("categoryTagSignature") < 4) {
        fail("categoryTagSignature", "requires at least four category/tag signatures");
      }
      break;
    case "swe-bench-verified":
      requireStrings("repository");
      if (distinct("repository") !== 5) {
        fail("repository", "requires five distinct repositories");
      }
      break;
    case "bfcl": {
      requireStrings("category");
      const categories = values("category");
      if (new Set(categories).size < 4) {
        fail("category", "requires at least four categories");
      }
      if (!categories.some((value) =>
        typeof value === "string"
        && /(^|[-_.+])(multiple|parallel)($|[-_.+])/i.test(value)
      )) {
        fail("category", "requires an exact multiple or parallel category token");
      }
      break;
    }
    case "tau2":
      requireStrings("evaluationActionSignature");
      if (distinct("evaluationActionSignature") !== 5) {
        fail("evaluationActionSignature", "requires five distinct action signatures");
      }
      break;
    case "webarena": {
      requireStrings("site");
      const counts = occurrenceCounts(values("site"));
      if (counts.size < 3 || [...counts.values()].some((count) => count > 2)) {
        fail("site", "requires at least three sites and at most two tasks per site");
      }
      break;
    }
    case "gaia": {
      const levels = values("level");
      const levelSet = new Set(levels);
      if (!levels.every((value) => value === 1 || value === 2 || value === 3)
        || ![1, 2, 3].every((value) => levelSet.has(value))) {
        fail("level", "requires valid levels 1, 2, and 3");
      }
      const fileBacked = values("fileBacked");
      if (!fileBacked.every((value) => typeof value === "boolean")
        || fileBacked.filter(Boolean).length < 2) {
        fail("fileBacked", "requires booleans and at least two file-backed tasks");
      }
      break;
    }
    case "coding-bench": {
      const counts = occurrenceCounts(values("dataset"));
      if (counts.get("humaneval+") !== 2
        || counts.get("mbpp+") !== 1
        || counts.get("bigcodebench") !== 2
        || counts.size !== 3) {
        fail("dataset", "requires two HumanEval+, one MBPP+, and two BigCodeBench tasks");
      }
      break;
    }
    case "spider2":
      requireStrings("database");
      if (distinct("database") !== 5) {
        fail("database", "requires five distinct databases");
      }
      break;
    case "assistantbench":
      requireStrings("difficulty");
      if (distinct("difficulty") < 2) {
        fail("difficulty", "requires at least two difficulty labels");
      }
      break;
    case "toolathlon":
      requireStrings("taskName");
      requireStrings("toolSetSignature");
      if (distinct("taskName") !== 5 || distinct("toolSetSignature") < 3) {
        fail("toolSetSignature", "requires five task names and three tool-set signatures");
      }
      break;
  }
  return errors;
}

function parseCanonicalJsonArtifact(name, bytes, fail) {
  if (!isFinal50ByteInput(bytes)) return undefined;
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true
    }).decode(bytes);
    const value = JSON.parse(text);
    if (canonicalizeFinal50Json(value) !== text) {
      fail(name, "JSON artifact must use canonical encoding");
    }
    return value;
  } catch {
    fail(name, "JSON artifact is malformed");
    return undefined;
  }
}

function verifyRequiredArtifact(fail, path, expected, bytes) {
  if (!isFinal50ByteInput(bytes)) {
    fail(path, "independent artifact bytes are required");
    return;
  }
  assertSha(expected, path, fail);
  if (SHA256.test(expected ?? "") && sha256Hex(bytes) !== expected) {
    fail(path, "artifact digest mismatch");
  }
}

function assertKnownFinal50ArtifactFields(artifacts, fail) {
  if (!isRecord(artifacts)) {
    fail("artifacts", "must be an object");
    return;
  }
  for (const field of Object.keys(artifacts)) {
    if (!KNOWN_FINAL50_ARTIFACT_FIELDS.includes(field)) {
      fail(`artifacts.${field}`, "unknown artifact field");
    }
  }
}

function assertSourceArtifactMaps(artifacts, fail) {
  for (const field of SOURCE_EVIDENCE_ARTIFACT_MAP_FIELDS) {
    assertExactArtifactMap(
      artifacts[field],
      FINAL50_SOURCES,
      `artifacts.${field}`,
      fail
    );
  }
}

function assertTaskArtifactMaps(candidateManifest, artifacts, fail) {
  const candidates = Array.isArray(candidateManifest?.candidates)
    ? candidateManifest.candidates
    : [];
  const expectedKeys = candidates.map(
    (candidate) => `${candidate?.source}\0${candidate?.sourceTaskId}`
  );
  for (const field of TASK_ARTIFACT_MAP_FIELDS) {
    assertExactArtifactMap(
      artifacts[field],
      expectedKeys,
      `artifacts.${field}`,
      fail
    );
  }
}

function assertExactArtifactMap(value, expectedKeys, path, fail) {
  if (!isRecord(value)) {
    fail(path, "must be an artifact byte map");
    return;
  }
  const actual = Object.keys(value).sort(compareFinal50Text);
  const expected = [...new Set(expectedKeys)].sort(compareFinal50Text);
  if (actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])) {
    fail(path, "must contain exactly the approved artifact entries");
  }
}

function assertExactKeys(value, expectedKeys, path, fail) {
  if (!isRecord(value)) {
    fail(path, "must be an object");
    return;
  }
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])) {
    fail(path, `must contain exactly: ${expected.join(", ")}`);
  }
}

function assertUnique(set, value, path, fail) {
  if (value === undefined || value === null || value === "") {
    fail(path, "value is required");
    return;
  }
  if (set.has(value)) {
    fail(path, "value must be unique");
  }
  set.add(value);
}

function assertSha(value, path, fail) {
  if (!SHA256.test(value ?? "")) {
    fail(path, "must be a lowercase SHA-256");
  }
}

function assertNormalizedString(value, path, fail) {
  if (typeof value !== "string"
    || value.length === 0
    || value !== value.trim()
    || !NORMALIZED_TOKEN.test(value)) {
    fail(path, "must be a normalized non-empty string");
  }
}

function assertIsoDate(value, path, fail) {
  if (typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) {
    fail(path, "must be a canonical ISO-8601 timestamp");
  }
}

function strictBase64(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("base64 value is required");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error("non-canonical base64");
  }
  return decoded;
}

function occurrenceCounts(values) {
  const counts = new Map();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

function compareFinal50Text(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function snapshotFinal50ManifestInput(value) {
  const issues = [];
  const captured = captureFinal50ManifestInput(
    value,
    "$",
    new WeakSet(),
    (path, message) => issues.push({ path, message })
  );
  return { issues, value: captured };
}

function captureFinal50ManifestInput(value, path, seen, fail) {
  if (value === null
    || typeof value === "string"
    || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      fail(path, "manifest numbers must be finite");
    }
    return value;
  }
  if (typeof value !== "object") {
    fail(path, "manifest must contain only JSON-compatible values");
    return value;
  }
  if (seen.has(value)) {
    fail(path, "manifest must not contain cyclic references");
    return null;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const ownKeys = Reflect.ownKeys(value);
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
      const length = lengthDescriptor?.value;
      if (!Number.isSafeInteger(length) || length < 0 || length > 10_000) {
        fail(path, "manifest array length is invalid");
        return [];
      }
      for (const key of ownKeys) {
        if (typeof key !== "string") {
          fail(path, "manifest arrays must not contain symbol keys");
          continue;
        }
        if (key === "length") continue;
        if (!/^(?:0|[1-9][0-9]*)$/u.test(key)
          || Number(key) >= length) {
          fail(`${path}.${key}`, "manifest arrays must not contain extra fields");
        }
      }
      const result = [];
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined) {
          fail(`${path}[${index}]`, "manifest arrays must not contain holes");
          result.push(null);
          continue;
        }
        if (!descriptor.enumerable
          || descriptor.get !== undefined
          || descriptor.set !== undefined) {
          fail(
            `${path}[${index}]`,
            "manifest array entries must be enumerable data properties"
          );
          result.push(null);
          continue;
        }
        result.push(captureFinal50ManifestInput(
          descriptor.value,
          `${path}[${index}]`,
          seen,
          fail
        ));
      }
      return result;
    }

    const result = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") {
        fail(path, "manifest objects must not contain symbol keys");
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable) {
        fail(`${path}.${key}`, "manifest fields must be enumerable data properties");
        continue;
      }
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        fail(`${path}.${key}`, "manifest fields must not use accessors");
        continue;
      }
      result[key] = captureFinal50ManifestInput(
        descriptor.value,
        `${path}.${key}`,
        seen,
        fail
      );
    }
    return result;
  } catch (error) {
    fail(
      path,
      error instanceof Error
        ? `manifest snapshot failed: ${error.message}`
        : "manifest snapshot failed"
    );
    return null;
  } finally {
    seen.delete(value);
  }
}

function cloneFinal50ArtifactInputs(value) {
  const byteInfo = inspectFinal50ByteInput(value);
  if (byteInfo?.kind === "shared") {
    throw new TypeError("shared-memory byte input is not allowed");
  }
  if (byteInfo?.kind === "invalid") {
    throw new TypeError("invalid byte input");
  }
  if (byteInfo?.kind === "bytes") {
    return cloneFinal50ByteInput(byteInfo);
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneFinal50ArtifactInputs(item));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        cloneFinal50ArtifactInputs(item)
      ])
    );
  }
  return value;
}

function isFinal50ByteInput(value) {
  const byteInfo = inspectFinal50ByteInput(value);
  return byteInfo?.kind === "bytes" && byteInfo.byteLength > 0;
}

function releaseAuthorizationSizeIssue(input) {
  const byteInfo = inspectFinal50ByteInput(input?.releaseAuthorizationBytes);
  if (byteInfo?.kind === "bytes"
    && byteInfo.byteLength > MAX_RELEASE_AUTHORIZATION_BYTES) {
    return {
      path: "releaseAuthorizationBytes",
      message:
        `must not exceed ${MAX_RELEASE_AUTHORIZATION_BYTES} bytes (64 KiB)`
    };
  }
  return undefined;
}

function snapshotFinal50ArtifactInputs(value) {
  const issues = [];
  const state = { aggregateBytes: 0 };
  const captured = captureFinal50ArtifactInputs(
    value,
    "artifacts",
    state,
    (path, message) => issues.push({ path, message })
  );
  if (issues.length > 0) return { issues };
  try {
    return { issues, value: cloneFinal50ArtifactInputs(captured) };
  } catch (error) {
    return {
      issues: [{
        path: "artifacts",
        message: error instanceof Error ? error.message : "invalid artifact input"
      }]
    };
  }
}

function captureFinal50ArtifactInputs(value, path, state, fail) {
  const byteInfo = inspectFinal50ByteInput(value);
  if (byteInfo?.kind === "shared") {
    fail(path, "shared-memory byte input is not allowed");
    return value;
  }
  if (byteInfo?.kind === "invalid") {
    fail(path, "invalid byte input");
    return value;
  }
  if (byteInfo?.kind === "bytes") {
    if (byteInfo.byteLength > MAX_FINAL50_ARTIFACT_BYTES) {
      fail(
        path,
        `artifact must not exceed ${MAX_FINAL50_ARTIFACT_BYTES} bytes (16 MiB)`
      );
    }
    state.aggregateBytes += byteInfo.byteLength;
    if (state.aggregateBytes > MAX_FINAL50_ARTIFACT_AGGREGATE_BYTES) {
      fail(
        path,
        "aggregate artifact bytes must not exceed 67108864 bytes (64 MiB)"
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => captureFinal50ArtifactInputs(
      item,
      `${path}[${index}]`,
      state,
      fail
    ));
  }
  if (!isRecord(value)) return value;

  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      fail(path, "artifact objects must not contain symbol keys");
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable) {
      fail(`${path}.${key}`, "artifact fields must be enumerable data properties");
      continue;
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      fail(`${path}.${key}`, "artifact fields must not use accessors");
      continue;
    }
    result[key] = captureFinal50ArtifactInputs(
      descriptor.value,
      `${path}.${key}`,
      state,
      fail
    );
  }
  return result;
}

function inspectFinal50ByteInput(value) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    return undefined;
  }
  try {
    const buffer = TYPED_ARRAY_BUFFER_GETTER.call(value);
    if (isSharedFinal50BackingBuffer(buffer)) return { kind: "shared" };
    return {
      kind: "bytes",
      buffer,
      byteOffset: TYPED_ARRAY_BYTE_OFFSET_GETTER.call(value),
      byteLength: TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value)
    };
  } catch {
    return { kind: "invalid" };
  }
}

function isSharedFinal50BackingBuffer(value) {
  if (SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER === undefined) return false;
  try {
    SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(value);
    return true;
  } catch {
    return false;
  }
}

function cloneFinal50ByteInput({ buffer, byteOffset, byteLength }) {
  return Buffer.from(new Uint8Array(buffer, byteOffset, byteLength));
}

function sourceRule(jobType, evaluator, surfaces) {
  return Object.freeze({
    jobType,
    evaluator,
    surfaces: Object.freeze(surfaces)
  });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { closeSync, fstatSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TextDecoder } from "node:util";

import {
  FINAL50_SOURCES,
  canonicalizeFinal50Json,
  deriveFinal50Precommitment,
  deriveFinal50Seed,
  final50SurfacePlan,
  selectFinal50Candidates,
  sha256Hex,
  validateFinal50SelectionInputs,
  verifyFinal50ReleaseAuthorization
} from "./final-50-release-gate/final50-validator.mjs";

const SELECTOR_PATH = "tools/final-50-selector.mjs";
const VALIDATOR_PATH =
  "tools/final-50-release-gate/final50-validator.mjs";
const PRECOMMIT_PROTOCOL = "omega-final-50-selector-precommitment/v1";
const INDEX_PROTOCOL = "omega-final-50-selector-artifact-index/v1";
const DEPENDENCY_BUNDLE_PROTOCOL =
  "omega-final-50-selector-dependency-bundle/v1";
export const FINAL50_SELECTOR_DEPENDENCY_BUNDLE_PROTOCOL =
  DEPENDENCY_BUNDLE_PROTOCOL;
const ENTROPY_BOUNDARY =
  "signed-precommit-and-single-issuance-registry/v1";
export const FINAL50_TRUSTED_LAUNCHER_ATTESTATION_PROTOCOL =
  "omega-final-50-trusted-launcher-attestation/v1";
export const FINAL50_TRUSTED_LAUNCHER_CHILD_ARGV_PROTOCOL =
  "omega-final-50-trusted-launcher-child-argv/v1";
export const FINAL50_PRECOMMIT_RECEIPT_PROTOCOL =
  "omega-final-50-precommit-publication-receipt/v1";
export const FINAL50_ISSUANCE_RECEIPT_PROTOCOL =
  "omega-final-50-selection-issuance-receipt/v1";
export const FINAL50_SELECTION_ENTROPY_PROTOCOL =
  "omega-final-50-selection-entropy/v2";
export const FINAL50_DIRECT_API_OUTPUT_PROTOCOL =
  "omega-final-50-selector-direct-api-output/v1";
const SHA256 = /^[0-9a-f]{64}$/;
const GIT_OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const NORMALIZED = /^[a-z0-9][a-z0-9._+/:@-]*$/i;
const SELECTOR_DEPENDENCIES = Object.freeze([
  Object.freeze({ path: SELECTOR_PATH, url: import.meta.url }),
  Object.freeze({
    path: VALIDATOR_PATH,
    url: new URL(
      "./final-50-release-gate/final50-validator.mjs",
      import.meta.url
    ).href
  })
]);
const RELEASE_FIELDS = [
  "campaignId", "launcherSha256", "nodeSha256",
  "releaseGitCommit", "releaseGitTree",
  "buildArtifactSha256", "agentCompositionFingerprint", "parityProfile",
  "model", "policySha256", "thresholds"
];
const PARITY_FIELDS = [
  "profileId", "controllerReceiptProtocol", "toolInventorySha256",
  "approvalMode", "durabilityBackend", "rsiEnabled"
];
const MODEL_FIELDS = ["provider", "model", "authRoute", "configSha256"];
const THRESHOLD_FIELDS = [
  "minimumHeadlinePasses", "minimumPassesPerSource",
  "minimumPassRatePerSurface", "maximumIntegrityViolations"
];
const ENTROPY_FIELDS = [
  "protocol", "campaignId", "precommitmentSha256", "entropyHex",
  "precommitPublicationReceiptSha256", "issuanceSequence", "issuedAt",
  "issuer"
];
const RECEIPT_FIELDS = ["protocol", "statement", "signature"];
const PRECOMMIT_RECEIPT_STATEMENT_FIELDS = [
  "campaignId", "precommitmentSha256", "precommitmentArtifactSha256",
  "publishedAt", "publisher", "registryKeyFingerprintSha256",
  "registryRootIdentitySha256"
];
const ISSUANCE_RECEIPT_STATEMENT_FIELDS = [
  "campaignId", "precommitmentSha256",
  "precommitPublicationReceiptSha256", "selectionEntropySha256",
  "issuanceSequence", "consumedAt", "registryKeyFingerprintSha256",
  "registryRootIdentitySha256"
];
const ARTIFACT_FIELDS = [
  "candidateManifestBytes", "sourceLockSetBytes", "sourceLockBytes",
  "officialSourceSnapshotBytes", "eligibilityExtractorBytes",
  "readinessSnapshotBytes", "quarantineLedgerBytes",
  "priorAttemptLedgerBytes", "taskMaterialBytes", "promptBytes",
  "taskPayloadBytes", "evaluatorImplementationBytes"
];
const BYTE_MAP_FIELDS = ARTIFACT_FIELDS.slice(2);
const RELEASE_ARTIFACT_BYTE_FIELDS = [
  "policyBytes", "buildArtifactBytes", "modelConfigBytes",
  "compositionBytes", "toolInventoryBytes"
];
const PHASE_ONE_FIELDS = [
  "releaseInputBytes", ...RELEASE_ARTIFACT_BYTE_FIELDS, "selectionArtifacts",
  "releaseAuthorizationBytes",
  "releaseAuthorizationAuthoritySpkiBytes",
  "trustedReleaseAuthorizationAuthorityFingerprintSha256",
  "trustedRepositoryPath"
];
const PHASE_TWO_FIELDS = [
  ...PHASE_ONE_FIELDS, "precommitmentArtifactBytes",
  "precommitPublicationReceiptBytes", "selectionEntropyBytes",
  "selectionIssuanceReceiptBytes", "registryPublicKeySpkiBytes"
];
const PRECOMMIT_FIELDS = [
  "protocol", "releaseInput", "selectorPath", "selectorSha256",
  "selectorDependencyClosure", "sourceLockSetSha256",
  "candidateManifestSha256", "precommitmentSha256",
  "entropyTrustBoundary", "registryPublicKeyFingerprintSha256",
  "registryRootIdentitySha256",
  "releaseAuthorizationSha256",
  "releaseAuthorizationAuthorityFingerprintSha256"
];
const REGISTRY_EVIDENCE_FIELDS = [
  "campaignId", "precommitmentSha256",
  "registryPublicKeyFingerprintSha256", "precommitmentArtifactBytes",
  "precommitPublicationReceiptBytes", "selectionEntropyBytes",
  "selectionIssuanceReceiptBytes", "registryPublicKeySpkiBytes"
];
const MAX_SELECTOR_CLI_INPUT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SELECTOR_CLI_TOTAL_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_ARTIFACT_INDEX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ARTIFACT_INDEX_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_ARTIFACT_INDEX_TOTAL_DECODED_BYTES = 16 * 1024 * 1024;
const MAX_ARTIFACT_INDEX_MAP_ENTRIES = 512;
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

export class Final50SelectorError extends Error {
  constructor(issues) {
    const stable = issues.map(({ path, message }) => ({ path, message }));
    super(`Final-50 selection failed:\n${stable
      .map(({ path, message }) => `- ${path}: ${message}`).join("\n")}`);
    this.name = "Final50SelectorError";
    this.issues = stable;
  }
}

const EXECUTING_SELECTOR_BUNDLE = loadExecutingSelectorBundle();
const EXECUTING_SELECTOR_BUNDLE_BYTES =
  canonicalBytes(EXECUTING_SELECTOR_BUNDLE);
const EXECUTING_SELECTOR_SHA256 =
  sha256Hex(EXECUTING_SELECTOR_BUNDLE_BYTES);
const EXECUTING_NODE_SHA256 = sha256Hex(readFileSync(process.execPath));

export async function createFinal50Precommitment(input) {
  return directApiOutput(
    "precommitment",
    await createFinal50PrecommitmentEvidence(input)
  );
}

export async function createFinal50Selection(input) {
  return directApiOutput(
    "selection",
    await createFinal50SelectionEvidence(input)
  );
}

async function createFinal50PrecommitmentEvidence(input) {
  const state = validatePhase(snapshotInput(input), PHASE_ONE_FIELDS);
  return precommitArtifact(state);
}

async function createFinal50SelectionEvidence(input) {
  const snapshot = snapshotInput(input);
  const state = validatePhase(snapshot, PHASE_TWO_FIELDS);
  const issues = [];
  const precommit = decodeCanonical(
    snapshot.precommitmentArtifactBytes, "precommitmentArtifact", issues
  );
  exact(precommit, PRECOMMIT_FIELDS, "precommitmentArtifact", issues);
  if (precommit?.protocol !== PRECOMMIT_PROTOCOL) {
    issue(issues, "precommitmentArtifact.protocol", "unsupported protocol");
  }
  const entropy = decodeCanonical(
    snapshot.selectionEntropyBytes, "selectionEntropy", issues
  );
  validateEntropy(entropy, issues);
  const selectorSha256 = state.selectorSha256;
  const expected = precommitArtifact(state);
  if (canonicalizeFinal50Json(precommit)
    !== canonicalizeFinal50Json(expected)) {
    issue(
      issues, "precommitmentArtifact",
      "must be the exact phase-one result for these validated inputs"
    );
  }
  if (entropy.campaignId !== state.release.campaignId) {
    issue(
      issues, "selectionEntropy.campaignId",
      "must match the externally trusted campaign id"
    );
  }
  if (entropy.precommitmentSha256 !== expected.precommitmentSha256) {
    issue(
      issues, "selectionEntropy.precommitmentSha256",
      "must match the exact phase-one precommitment"
    );
  }
  validateRegistryEvidence(snapshot, state, expected, entropy, issues);
  fail(issues);

  const derivation = derivationManifest(
    state, selectorSha256, expected.precommitmentSha256, entropy.entropyHex
  );
  const seed = deriveFinal50Seed(derivation);
  const selection = selectFinal50Candidates(state.candidateManifest, seed);
  if (selection.errors.length > 0) {
    throw new Final50SelectorError(selection.errors);
  }
  if (selection.selected.length !== 50) {
    throw new Final50SelectorError([{
      path: "candidateManifest",
      message: "normative selector did not return exactly 50 tasks"
    }]);
  }
  return selectionFragment({
    state,
    selectorSha256,
    precommitmentSha256: expected.precommitmentSha256,
    entropy,
    entropyBytes: snapshot.selectionEntropyBytes,
    precommitPublicationReceiptBytes:
      snapshot.precommitPublicationReceiptBytes,
    selectionIssuanceReceiptBytes:
      snapshot.selectionIssuanceReceiptBytes,
    seed,
    selected: selection.selected
  });
}

function directApiOutput(kind, result) {
  return Object.freeze({
    protocol: FINAL50_DIRECT_API_OUTPUT_PROTOCOL,
    kind,
    releaseEvidence: "unattested-direct-api",
    noGo: "JavaScript cannot authenticate launcher provenance. This output "
      + "is not Final-50 release evidence; only a native-supervisor-signed "
      + "execution receipt may authorize release evidence.",
    result: structuredClone(result)
  });
}

export const canonicalFinal50PrecommitmentBytes = canonicalBytes;
export const canonicalFinal50SelectionBytes = canonicalBytes;
export function canonicalFinal50SelectorDependencyBundleBytes() {
  return Buffer.from(EXECUTING_SELECTOR_BUNDLE_BYTES);
}
export function canonicalFinal50RegistryReceiptSigningBytes(receipt) {
  const snapshot = snapshotInput(receipt, "receipt");
  const issues = [];
  exact(snapshot, RECEIPT_FIELDS, "receipt", issues);
  if (![FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
    FINAL50_ISSUANCE_RECEIPT_PROTOCOL].includes(snapshot?.protocol)) {
    issue(issues, "receipt.protocol", "unsupported protocol");
  }
  const statementFields = snapshot?.protocol
    === FINAL50_PRECOMMIT_RECEIPT_PROTOCOL
    ? PRECOMMIT_RECEIPT_STATEMENT_FIELDS
    : ISSUANCE_RECEIPT_STATEMENT_FIELDS;
  exact(snapshot?.statement, statementFields, "receipt.statement", issues);
  const signature = strictBase64(
    snapshot?.signature,
    "receipt.signature",
    issues
  );
  if (signature.byteLength !== 64) {
    issue(issues, "receipt.signature", "must be a 64-byte Ed25519 signature");
  }
  fail(issues);
  return canonicalBytes({
    protocol: snapshot.protocol,
    statement: snapshot.statement
  });
}
export function verifyFinal50RegistryEvidence(input) {
  const snapshot = snapshotInput(input, "registryEvidence");
  const issues = [];
  exact(snapshot, REGISTRY_EVIDENCE_FIELDS, "registryEvidence", issues);
  normalized(snapshot.campaignId, "registryEvidence.campaignId", issues);
  sha(
    snapshot.precommitmentSha256,
    "registryEvidence.precommitmentSha256",
    issues
  );
  sha(
    snapshot.registryPublicKeyFingerprintSha256,
    "registryEvidence.registryPublicKeyFingerprintSha256",
    issues
  );
  const precommit = decodeCanonical(
    snapshot.precommitmentArtifactBytes,
    "precommitmentArtifact",
    issues
  );
  validateStandalonePrecommitmentArtifact(precommit, issues);
  if (precommit?.releaseInput?.campaignId !== snapshot.campaignId) {
    issue(
      issues,
      "precommitmentArtifact.releaseInput.campaignId",
      "must match the expected campaign"
    );
  }
  if (precommit?.precommitmentSha256 !== snapshot.precommitmentSha256) {
    issue(
      issues,
      "precommitmentArtifact.precommitmentSha256",
      "must match the expected precommitment"
    );
  }
  if (precommit?.registryPublicKeyFingerprintSha256
    !== snapshot.registryPublicKeyFingerprintSha256) {
    issue(
      issues,
      "precommitmentArtifact.registryPublicKeyFingerprintSha256",
      "must match the expected registry key fingerprint"
    );
  }
  sha(
    precommit?.registryRootIdentitySha256,
    "precommitmentArtifact.registryRootIdentitySha256",
    issues
  );
  const entropy = decodeCanonical(
    snapshot.selectionEntropyBytes,
    "selectionEntropy",
    issues
  );
  validateEntropy(entropy, issues);
  if (entropy?.campaignId !== snapshot.campaignId) {
    issue(
      issues,
      "selectionEntropy.campaignId",
      "must match the expected campaign"
    );
  }
  if (entropy?.precommitmentSha256 !== snapshot.precommitmentSha256) {
    issue(
      issues,
      "selectionEntropy.precommitmentSha256",
      "must match the expected precommitment"
    );
  }
  validateRegistryEvidence(
    snapshot,
    {
      release: { campaignId: snapshot.campaignId },
      registryPublicKeyFingerprintSha256:
        snapshot.registryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        precommit?.registryRootIdentitySha256
    },
    precommit,
    entropy,
    issues
  );
  fail(issues);
  return {
    precommitPublicationReceiptSha256:
      sha256Hex(snapshot.precommitPublicationReceiptBytes),
    selectionEntropySha256: sha256Hex(snapshot.selectionEntropyBytes),
    selectionIssuanceReceiptSha256:
      sha256Hex(snapshot.selectionIssuanceReceiptBytes),
    registryPublicKeyFingerprintSha256:
      snapshot.registryPublicKeyFingerprintSha256,
    registryRootIdentitySha256: precommit?.registryRootIdentitySha256
  };
}

function validateStandalonePrecommitmentArtifact(precommit, issues) {
  exact(precommit, PRECOMMIT_FIELDS, "precommitmentArtifact", issues);
  if (precommit?.protocol !== PRECOMMIT_PROTOCOL) {
    issue(issues, "precommitmentArtifact.protocol", "unsupported protocol");
  }
  validateRelease(precommit?.releaseInput, issues);
  if (precommit?.selectorPath !== SELECTOR_PATH) {
    issue(
      issues,
      "precommitmentArtifact.selectorPath",
      `must be exactly ${SELECTOR_PATH}`
    );
  }
  for (const field of [
    "selectorSha256",
    "sourceLockSetSha256",
    "candidateManifestSha256",
    "precommitmentSha256",
    "registryPublicKeyFingerprintSha256",
    "registryRootIdentitySha256",
    "releaseAuthorizationSha256",
    "releaseAuthorizationAuthorityFingerprintSha256"
  ]) {
    sha(
      precommit?.[field],
      `precommitmentArtifact.${field}`,
      issues
    );
  }
  if (precommit?.entropyTrustBoundary !== ENTROPY_BOUNDARY) {
    issue(
      issues,
      "precommitmentArtifact.entropyTrustBoundary",
      `must be exactly ${ENTROPY_BOUNDARY}`
    );
  }
  const closure = precommit?.selectorDependencyClosure;
  exact(
    closure,
    ["protocol", "files"],
    "precommitmentArtifact.selectorDependencyClosure",
    issues
  );
  if (closure?.protocol !== DEPENDENCY_BUNDLE_PROTOCOL) {
    issue(
      issues,
      "precommitmentArtifact.selectorDependencyClosure.protocol",
      "unsupported protocol"
    );
  }
  if (!Array.isArray(closure?.files)
    || closure.files.length !== SELECTOR_DEPENDENCIES.length) {
    issue(
      issues,
      "precommitmentArtifact.selectorDependencyClosure.files",
      "must contain the exact selector and validator dependency closure"
    );
  } else {
    const expectedFiles = EXECUTING_SELECTOR_BUNDLE.files;
    closure.files.forEach((entry, index) => {
      const path =
        `precommitmentArtifact.selectorDependencyClosure.files[${index}]`;
      exact(entry, ["path", "sha256", "bytesBase64"], path, issues);
      const expected = expectedFiles[index];
      if (entry?.path !== expected.path) {
        issue(issues, `${path}.path`, `must be exactly ${expected.path}`);
      }
      sha(entry?.sha256, `${path}.sha256`, issues);
      const embedded = strictBase64(
        entry?.bytesBase64,
        `${path}.bytesBase64`,
        issues
      );
      if (embedded.byteLength > 0
        && entry?.sha256 !== sha256Hex(embedded)) {
        issue(issues, `${path}.sha256`, "must bind the embedded bytes");
      }
      if (embedded.byteLength > 0
        && !embedded.equals(Buffer.from(expected.bytesBase64, "base64"))) {
        issue(
          issues,
          `${path}.bytesBase64`,
          "must match the dependency bytes executing this verification"
        );
      }
    });
  }
  if (isRecord(closure)) {
    const closureBytes = canonicalBytes(closure);
    if (precommit?.selectorSha256 !== sha256Hex(closureBytes)) {
      issue(
        issues,
        "precommitmentArtifact.selectorSha256",
        "must bind the canonical selector dependency closure"
      );
    }
    if (!closureBytes.equals(EXECUTING_SELECTOR_BUNDLE_BYTES)) {
      issue(
        issues,
        "precommitmentArtifact.selectorDependencyClosure",
        "must match the dependency closure executing this verification"
      );
    }
  }
  if (precommit?.releaseInput?.nodeSha256 !== EXECUTING_NODE_SHA256) {
    issue(
      issues,
      "precommitmentArtifact.releaseInput.nodeSha256",
      "must match the exact Node executable running verification"
    );
  }
  if (isRecord(precommit?.releaseInput)) {
    const state = {
      release: precommit.releaseInput,
      selectorSha256: precommit.selectorSha256,
      sourceLockSetSha256: precommit.sourceLockSetSha256,
      candidateManifestSha256: precommit.candidateManifestSha256,
      registryPublicKeyFingerprintSha256:
        precommit.registryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        precommit.registryRootIdentitySha256,
      releaseAuthorizationSha256:
        precommit.releaseAuthorizationSha256,
      releaseAuthorizationAuthorityFingerprintSha256:
        precommit.releaseAuthorizationAuthorityFingerprintSha256
    };
    const recomputed = deriveFinal50Precommitment(
      derivationManifest(state, precommit.selectorSha256, "", "")
    );
    if (precommit.precommitmentSha256 !== recomputed) {
      issue(
        issues,
        "precommitmentArtifact.precommitmentSha256",
        "does not recompute from the canonical precommit structure"
      );
    }
  }
}

export function canonicalFinal50ArtifactIndexBytes(input) {
  const snapshot = snapshotInput(input);
  const issues = [];
  exact(
    snapshot,
    [
      "releaseInputBytes",
      ...RELEASE_ARTIFACT_BYTE_FIELDS,
      "selectionArtifacts"
    ],
    "artifactIndexInput",
    issues
  );
  bytesRequired(snapshot.releaseInputBytes, "releaseInputBytes", issues);
  for (const field of RELEASE_ARTIFACT_BYTE_FIELDS) {
    bytesRequired(snapshot[field], field, issues);
  }
  validateArtifactContainer(snapshot.selectionArtifacts, issues);
  fail(issues);
  return canonicalBytes({
    protocol: INDEX_PROTOCOL,
    releaseInputBytes: base64(snapshot.releaseInputBytes),
    ...Object.fromEntries(RELEASE_ARTIFACT_BYTE_FIELDS.map((field) => [
      field,
      base64(snapshot[field])
    ])),
    selectionArtifacts: Object.fromEntries(ARTIFACT_FIELDS.map((field) => [
      field,
      BYTE_MAP_FIELDS.includes(field)
        ? encodeMap(snapshot.selectionArtifacts[field])
        : base64(snapshot.selectionArtifacts[field])
    ]))
  });
}

function validatePhase(input, expectedFields) {
  const issues = [];
  exact(input, expectedFields, "input", issues);
  bytesRequired(input.releaseInputBytes, "releaseInput", issues);
  for (const field of RELEASE_ARTIFACT_BYTE_FIELDS) {
    bytesRequired(input[field], field, issues);
  }
  validateArtifactContainer(input.selectionArtifacts, issues);
  const release = decodeCanonical(input.releaseInputBytes, "releaseInput", issues);
  validateRelease(release, issues);
  let releaseAuthorization;
  try {
    releaseAuthorization = verifyFinal50ReleaseAuthorization({
      releaseAuthorizationBytes: input.releaseAuthorizationBytes,
      releaseAuthorizationAuthoritySpkiBytes:
        input.releaseAuthorizationAuthoritySpkiBytes,
      trustedReleaseAuthorizationAuthorityFingerprintSha256:
        input.trustedReleaseAuthorizationAuthorityFingerprintSha256
    });
  } catch (error) {
    if (Array.isArray(error?.issues)) {
      for (const authorizationIssue of error.issues) {
        issue(issues, authorizationIssue.path, authorizationIssue.message);
      }
    } else {
      issue(
        issues,
        "releaseAuthorization",
        error instanceof Error ? error.message : "verification failed"
      );
    }
  }
  const selectorTrust = validateAuthorizedRoots(
    input,
    release,
    releaseAuthorization,
    issues
  );
  fail(issues);

  issues.push(...validateFinal50SelectionInputs({
    ...input.selectionArtifacts,
    trustedSourceLockSetSha256:
      releaseAuthorization.statement.sourceLockSetSha256
  }));
  fail(issues);
  return {
    release,
    candidateManifest: decodeCanonical(
      input.selectionArtifacts.candidateManifestBytes,
      "candidateManifest",
      issues
    ),
    candidateManifestSha256:
      sha256Hex(input.selectionArtifacts.candidateManifestBytes),
    sourceLockSetSha256:
      sha256Hex(input.selectionArtifacts.sourceLockSetBytes),
    selectorDependencyClosure: selectorTrust.bundle,
    selectorSha256: selectorTrust.sha256,
    registryPublicKeyFingerprintSha256:
      releaseAuthorization.statement.registryPublicKeyFingerprintSha256,
    registryRootIdentitySha256:
      releaseAuthorization.statement.registryRootIdentitySha256,
    releaseAuthorizationSha256:
      releaseAuthorization.releaseAuthorizationSha256,
    releaseAuthorizationAuthorityFingerprintSha256:
      releaseAuthorization.authorityKeyFingerprintSha256
  };
}

function validateArtifactContainer(value, issues) {
  exact(value, ARTIFACT_FIELDS, "selectionArtifacts", issues);
  if (!isRecord(value)) return;
  for (const field of ARTIFACT_FIELDS.slice(0, 2)) {
    bytesRequired(value[field], `selectionArtifacts.${field}`, issues);
  }
  for (const field of BYTE_MAP_FIELDS) {
    if (!isRecord(value[field])) {
      issue(issues, `selectionArtifacts.${field}`, "must be a byte map");
      continue;
    }
    for (const [key, bytes] of Object.entries(value[field])) {
      bytesRequired(bytes, `selectionArtifacts.${field}.${key}`, issues);
    }
  }
}

function validateRelease(value, issues) {
  exact(value, RELEASE_FIELDS, "releaseInput", issues);
  if (!isRecord(value)) return;
  normalized(value.campaignId, "releaseInput.campaignId", issues);
  for (const field of ["releaseGitCommit", "releaseGitTree"]) {
    if (!GIT_OBJECT_ID.test(value[field] ?? "")) {
      issue(issues, `releaseInput.${field}`, "must be a Git object id");
    }
  }
  for (const field of [
    "launcherSha256", "nodeSha256", "buildArtifactSha256",
    "agentCompositionFingerprint", "policySha256"
  ]) {
    sha(value[field], `releaseInput.${field}`, issues);
  }
  exact(value.parityProfile, PARITY_FIELDS, "releaseInput.parityProfile", issues);
  const parity = {
    profileId: "alpha-parity-v1",
    controllerReceiptProtocol: "omega-alpha-parity-receipt/v4",
    approvalMode: "frozen-policy",
    durabilityBackend: "task-scoped",
    rsiEnabled: false
  };
  for (const [field, expected] of Object.entries(parity)) {
    if (value.parityProfile?.[field] !== expected) {
      issue(
        issues, `releaseInput.parityProfile.${field}`,
        `must equal ${JSON.stringify(expected)}`
      );
    }
  }
  sha(
    value.parityProfile?.toolInventorySha256,
    "releaseInput.parityProfile.toolInventorySha256",
    issues
  );
  exact(value.model, MODEL_FIELDS, "releaseInput.model", issues);
  for (const field of ["provider", "model", "authRoute"]) {
    normalized(value.model?.[field], `releaseInput.model.${field}`, issues);
  }
  sha(value.model?.configSha256, "releaseInput.model.configSha256", issues);
  exact(value.thresholds, THRESHOLD_FIELDS, "releaseInput.thresholds", issues);
  const thresholds = value.thresholds ?? {};
  if (!Number.isInteger(thresholds.minimumHeadlinePasses)
    || thresholds.minimumHeadlinePasses < 40
    || thresholds.minimumHeadlinePasses > 50) {
    issue(
      issues, "releaseInput.thresholds.minimumHeadlinePasses",
      "must be an integer from 40 through 50"
    );
  }
  if (!Number.isInteger(thresholds.minimumPassesPerSource)
    || thresholds.minimumPassesPerSource < 3
    || thresholds.minimumPassesPerSource > 5) {
    issue(
      issues, "releaseInput.thresholds.minimumPassesPerSource",
      "must be an integer from 3 through 5"
    );
  }
  if (!Number.isFinite(thresholds.minimumPassRatePerSurface)
    || thresholds.minimumPassRatePerSurface < 0.75
    || thresholds.minimumPassRatePerSurface > 1) {
    issue(
      issues, "releaseInput.thresholds.minimumPassRatePerSurface",
      "must be from 0.75 through 1"
    );
  }
  if (thresholds.maximumIntegrityViolations !== 0) {
    issue(
      issues, "releaseInput.thresholds.maximumIntegrityViolations",
      "must be zero"
    );
  }
}

function validateAuthorizedRoots(
  input,
  release,
  releaseAuthorization,
  issues
) {
  const authorized = releaseAuthorization?.statement ?? {};
  for (const [authorizationField, releasePath, releaseValue] of [
    ["campaignId", "releaseInput.campaignId", release?.campaignId],
    [
      "launcherSha256",
      "releaseInput.launcherSha256",
      release?.launcherSha256
    ],
    ["nodeSha256", "releaseInput.nodeSha256", release?.nodeSha256],
    [
      "releaseGitCommit",
      "releaseInput.releaseGitCommit",
      release?.releaseGitCommit
    ],
    [
      "releaseGitTree",
      "releaseInput.releaseGitTree",
      release?.releaseGitTree
    ]
  ]) {
    if (authorized[authorizationField] !== releaseValue) {
      issue(
        issues,
        releasePath,
        `must match releaseAuthorization.statement.${authorizationField}`
      );
    }
  }
  if (authorized.nodeSha256 !== EXECUTING_NODE_SHA256) {
    issue(
      issues,
      "releaseAuthorization.statement.nodeSha256",
      "must match the exact Node executable running the selector"
    );
  }
  if (isBytes(input.selectionArtifacts?.sourceLockSetBytes)
    && authorized.sourceLockSetSha256
      !== sha256Hex(input.selectionArtifacts.sourceLockSetBytes)) {
    issue(
      issues,
      "releaseAuthorization.statement.sourceLockSetSha256",
      "must match the exact source-lock-set bytes"
    );
  }
  validateAuthorizedReleaseArtifacts(
    input,
    release,
    authorized,
    issues
  );
  if (typeof input.trustedRepositoryPath !== "string"
    || input.trustedRepositoryPath.length === 0
    || input.trustedRepositoryPath !== input.trustedRepositoryPath.trim()
    || input.trustedRepositoryPath.includes("\0")) {
    issue(
      issues,
      "trustedRepositoryPath",
      "must be a non-empty local Git object-store locator"
    );
  }
  if (issues.length > 0) {
    return {
      bundle: structuredClone(EXECUTING_SELECTOR_BUNDLE),
      sha256: EXECUTING_SELECTOR_SHA256
    };
  }
  try {
    const trusted = loadTrustedSelectorBundle({
      repositoryPath: input.trustedRepositoryPath,
      commit: authorized.releaseGitCommit,
      tree: authorized.releaseGitTree
    });
    if (!trusted.bytes.equals(EXECUTING_SELECTOR_BUNDLE_BYTES)) {
      issue(
        issues,
        "selectorDependencyClosure",
        "executing selector dependency bytes are dirty or substituted"
      );
    }
    if (authorized.selectorSha256 !== trusted.sha256) {
      issue(
        issues,
        "releaseAuthorization.statement.selectorSha256",
        "must match the selector dependency bundle resolved from the trusted release tree"
      );
    }
    if (authorized.selectorSha256 !== EXECUTING_SELECTOR_SHA256) {
      issue(
        issues,
        "releaseAuthorization.statement.selectorSha256",
        "must match the executing selector dependency bundle"
      );
    }
    return trusted;
  } catch (error) {
    issue(
      issues,
      "trustedRepositoryPath",
      error instanceof Error
        ? error.message
        : "could not resolve trusted Git objects"
    );
    return {
      bundle: structuredClone(EXECUTING_SELECTOR_BUNDLE),
      sha256: EXECUTING_SELECTOR_SHA256
    };
  }
}

function validateAuthorizedReleaseArtifacts(
  input,
  release,
  authorized,
  issues
) {
  const bindings = [
    {
      bytesField: "policyBytes",
      authorizationField: "policySha256",
      releasePath: "releaseInput.policySha256",
      releaseDigest: release?.policySha256
    },
    {
      bytesField: "buildArtifactBytes",
      authorizationField: "buildArtifactSha256",
      releasePath: "releaseInput.buildArtifactSha256",
      releaseDigest: release?.buildArtifactSha256
    },
    {
      bytesField: "modelConfigBytes",
      authorizationField: "modelConfigSha256",
      releasePath: "releaseInput.model.configSha256",
      releaseDigest: release?.model?.configSha256
    },
    {
      bytesField: "compositionBytes",
      authorizationField: "compositionSha256",
      releasePath: "releaseInput.agentCompositionFingerprint",
      releaseDigest: release?.agentCompositionFingerprint
    },
    {
      bytesField: "toolInventoryBytes",
      authorizationField: "toolInventorySha256",
      releasePath: "releaseInput.parityProfile.toolInventorySha256",
      releaseDigest: release?.parityProfile?.toolInventorySha256
    }
  ];
  for (const binding of bindings) {
    const trusted = authorized[binding.authorizationField];
    if (isBytes(input[binding.bytesField])
      && SHA256.test(trusted ?? "")
      && sha256Hex(input[binding.bytesField]) !== trusted) {
      issue(
        issues,
        `releaseAuthorization.statement.${binding.authorizationField}`,
        `must match the exact ${binding.bytesField}`
      );
    }
    if (SHA256.test(trusted ?? "")
      && binding.releaseDigest !== trusted) {
      issue(
        issues,
        binding.releasePath,
        `must match releaseAuthorization.statement.${binding.authorizationField}`
      );
    }
  }
}

function validateEntropy(value, issues) {
  exact(value, ENTROPY_FIELDS, "selectionEntropy", issues);
  if (!isRecord(value)) return;
  if (value.protocol !== FINAL50_SELECTION_ENTROPY_PROTOCOL) {
    issue(issues, "selectionEntropy.protocol", "unsupported protocol");
  }
  normalized(value.campaignId, "selectionEntropy.campaignId", issues);
  sha(
    value.precommitmentSha256,
    "selectionEntropy.precommitmentSha256",
    issues
  );
  sha(
    value.precommitPublicationReceiptSha256,
    "selectionEntropy.precommitPublicationReceiptSha256",
    issues
  );
  sha(value.entropyHex, "selectionEntropy.entropyHex", issues);
  if (/^0{64}$/.test(value.entropyHex ?? "")) {
    issue(issues, "selectionEntropy.entropyHex", "must not be all zeroes");
  }
  if (value.issuanceSequence !== 1) {
    issue(
      issues, "selectionEntropy.issuanceSequence",
      "must declare the first issuance"
    );
  }
  isoDate(value.issuedAt, "selectionEntropy.issuedAt", issues);
  normalized(value.issuer, "selectionEntropy.issuer", issues);
}

function validateRegistryEvidence(input, state, precommit, entropy, issues) {
  bytesRequired(
    input.registryPublicKeySpkiBytes,
    "registryPublicKeySpkiBytes",
    issues
  );
  bytesRequired(
    input.precommitPublicationReceiptBytes,
    "precommitPublicationReceiptBytes",
    issues
  );
  bytesRequired(
    input.selectionIssuanceReceiptBytes,
    "selectionIssuanceReceiptBytes",
    issues
  );
  const registryKey = loadRegistryPublicKey(
    input.registryPublicKeySpkiBytes,
    state.registryPublicKeyFingerprintSha256,
    issues
  );
  const publication = validateSignedRegistryReceipt({
    bytes: input.precommitPublicationReceiptBytes,
    path: "precommitPublicationReceipt",
    protocol: FINAL50_PRECOMMIT_RECEIPT_PROTOCOL,
    statementFields: PRECOMMIT_RECEIPT_STATEMENT_FIELDS,
    publicKey: registryKey,
    issues
  });
  const issuance = validateSignedRegistryReceipt({
    bytes: input.selectionIssuanceReceiptBytes,
    path: "selectionIssuanceReceipt",
    protocol: FINAL50_ISSUANCE_RECEIPT_PROTOCOL,
    statementFields: ISSUANCE_RECEIPT_STATEMENT_FIELDS,
    publicKey: registryKey,
    issues
  });
  const publicationStatement = publication?.statement;
  const issuanceStatement = issuance?.statement;
  const campaignId = state.release.campaignId;
  const precommitmentSha256 = precommit?.precommitmentSha256;
  const publicationSha256 = isBytes(
    input.precommitPublicationReceiptBytes
  )
    ? sha256Hex(input.precommitPublicationReceiptBytes)
    : "";
  const entropySha256 = isBytes(input.selectionEntropyBytes)
    ? sha256Hex(input.selectionEntropyBytes)
    : "";

  validateRegistryStatementCommon(
    publicationStatement,
    "precommitPublicationReceipt.statement",
    campaignId,
    precommitmentSha256,
    state.registryPublicKeyFingerprintSha256,
    state.registryRootIdentitySha256,
    issues
  );
  sha(
    publicationStatement?.precommitmentArtifactSha256,
    "precommitPublicationReceipt.statement.precommitmentArtifactSha256",
    issues
  );
  if (isBytes(input.precommitmentArtifactBytes)
    && publicationStatement?.precommitmentArtifactSha256
      !== sha256Hex(input.precommitmentArtifactBytes)) {
    issue(
      issues,
      "precommitPublicationReceipt.statement.precommitmentArtifactSha256",
      "must bind the exact validated precommitment artifact bytes"
    );
  }
  isoDate(
    publicationStatement?.publishedAt,
    "precommitPublicationReceipt.statement.publishedAt",
    issues
  );
  normalized(
    publicationStatement?.publisher,
    "precommitPublicationReceipt.statement.publisher",
    issues
  );

  validateRegistryStatementCommon(
    issuanceStatement,
    "selectionIssuanceReceipt.statement",
    campaignId,
    precommitmentSha256,
    state.registryPublicKeyFingerprintSha256,
    state.registryRootIdentitySha256,
    issues
  );
  sha(
    issuanceStatement?.precommitPublicationReceiptSha256,
    "selectionIssuanceReceipt.statement.precommitPublicationReceiptSha256",
    issues
  );
  sha(
    issuanceStatement?.selectionEntropySha256,
    "selectionIssuanceReceipt.statement.selectionEntropySha256",
    issues
  );
  if (issuanceStatement?.precommitPublicationReceiptSha256
    !== publicationSha256) {
    issue(
      issues,
      "selectionIssuanceReceipt.statement.precommitPublicationReceiptSha256",
      "must bind the exact signed precommit publication receipt"
    );
  }
  if (issuanceStatement?.selectionEntropySha256 !== entropySha256) {
    issue(
      issues,
      "selectionIssuanceReceipt.statement.selectionEntropySha256",
      "must bind the exact selection entropy artifact"
    );
  }
  if (issuanceStatement?.issuanceSequence !== 1) {
    issue(
      issues,
      "selectionIssuanceReceipt.statement.issuanceSequence",
      "must be the registry's first and only issuance"
    );
  }
  isoDate(
    issuanceStatement?.consumedAt,
    "selectionIssuanceReceipt.statement.consumedAt",
    issues
  );

  if (entropy?.precommitPublicationReceiptSha256 !== publicationSha256) {
    issue(
      issues,
      "selectionEntropy.precommitPublicationReceiptSha256",
      "must bind the exact signed precommit publication receipt"
    );
  }
  const publishedAt = Date.parse(publicationStatement?.publishedAt ?? "");
  const issuedAt = Date.parse(entropy?.issuedAt ?? "");
  const consumedAt = Date.parse(issuanceStatement?.consumedAt ?? "");
  if (Number.isFinite(publishedAt) && Number.isFinite(issuedAt)
    && publishedAt > issuedAt) {
    issue(
      issues,
      "selectionEntropy.issuedAt",
      "must not precede precommit publication"
    );
  }
  if (Number.isFinite(issuedAt) && Number.isFinite(consumedAt)
    && issuedAt > consumedAt) {
    issue(
      issues,
      "selectionIssuanceReceipt.statement.consumedAt",
      "must not precede entropy issuance"
    );
  }
}

function validateRegistryStatementCommon(
  statement,
  path,
  campaignId,
  precommitmentSha256,
  registryFingerprint,
  registryRootIdentitySha256,
  issues
) {
  normalized(statement?.campaignId, `${path}.campaignId`, issues);
  sha(statement?.precommitmentSha256, `${path}.precommitmentSha256`, issues);
  sha(
    statement?.registryKeyFingerprintSha256,
    `${path}.registryKeyFingerprintSha256`,
    issues
  );
  sha(
    statement?.registryRootIdentitySha256,
    `${path}.registryRootIdentitySha256`,
    issues
  );
  if (statement?.campaignId !== campaignId) {
    issue(issues, `${path}.campaignId`, "must match the trusted campaign");
  }
  if (statement?.precommitmentSha256 !== precommitmentSha256) {
    issue(
      issues,
      `${path}.precommitmentSha256`,
      "must match the exact phase-one precommitment"
    );
  }
  if (statement?.registryKeyFingerprintSha256 !== registryFingerprint) {
    issue(
      issues,
      `${path}.registryKeyFingerprintSha256`,
      "must match the externally trusted registry key fingerprint"
    );
  }
  if (statement?.registryRootIdentitySha256 !== registryRootIdentitySha256) {
    issue(
      issues,
      `${path}.registryRootIdentitySha256`,
      "must match the signed registry root identity"
    );
  }
}

function validateSignedRegistryReceipt({
  bytes, path, protocol, statementFields, publicKey, issues
}) {
  const receipt = decodeCanonical(bytes, path, issues);
  exact(receipt, RECEIPT_FIELDS, path, issues);
  if (receipt?.protocol !== protocol) {
    issue(issues, `${path}.protocol`, "unsupported protocol");
  }
  exact(receipt?.statement, statementFields, `${path}.statement`, issues);
  const signature = strictBase64(
    receipt?.signature,
    `${path}.signature`,
    issues
  );
  if (signature.byteLength !== 64) {
    issue(issues, `${path}.signature`, "must be a 64-byte Ed25519 signature");
  }
  if (publicKey !== undefined && signature.byteLength === 64
    && isRecord(receipt?.statement)) {
    let valid = false;
    try {
      valid = verifySignature(
        null,
        canonicalBytes({
          protocol: receipt.protocol,
          statement: receipt.statement
        }),
        publicKey,
        signature
      );
    } catch {
      valid = false;
    }
    if (!valid) {
      issue(
        issues,
        `${path}.signature`,
        "Ed25519 signature is invalid for the trusted registry key"
      );
    }
  }
  return receipt;
}

function loadRegistryPublicKey(bytes, trustedFingerprint, issues) {
  if (!isBytes(bytes)) return undefined;
  let key;
  try {
    key = createPublicKey({
      key: Buffer.from(bytes),
      format: "der",
      type: "spki"
    });
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("not Ed25519");
    }
    const canonical = key.export({ format: "der", type: "spki" });
    if (!Buffer.from(canonical).equals(Buffer.from(bytes))) {
      throw new Error("non-canonical SPKI");
    }
  } catch {
    issue(
      issues,
      "registryPublicKeySpkiBytes",
      "must be canonical DER SPKI for an Ed25519 public key"
    );
    return undefined;
  }
  if (sha256Hex(bytes) !== trustedFingerprint) {
    issue(
      issues,
      "registryPublicKeySpkiBytes",
      "must match the externally trusted registry key fingerprint"
    );
  }
  return key;
}

function precommitArtifact(state) {
  return {
    protocol: PRECOMMIT_PROTOCOL,
    releaseInput: structuredClone(state.release),
    selectorPath: SELECTOR_PATH,
    selectorSha256: state.selectorSha256,
    selectorDependencyClosure:
      structuredClone(state.selectorDependencyClosure),
    sourceLockSetSha256: state.sourceLockSetSha256,
    candidateManifestSha256: state.candidateManifestSha256,
    precommitmentSha256: deriveFinal50Precommitment(
      derivationManifest(state, state.selectorSha256, "", "")
    ),
    entropyTrustBoundary: ENTROPY_BOUNDARY,
    registryPublicKeyFingerprintSha256:
      state.registryPublicKeyFingerprintSha256,
    registryRootIdentitySha256:
      state.registryRootIdentitySha256,
    releaseAuthorizationSha256:
      state.releaseAuthorizationSha256,
    releaseAuthorizationAuthorityFingerprintSha256:
      state.releaseAuthorizationAuthorityFingerprintSha256
  };
}

function derivationManifest(state, selectorSha256, precommitment, entropyHex) {
  const release = state.release;
  return {
    policy: { sha256: release.policySha256 },
    release: {
      launcherSha256: release.launcherSha256,
      nodeSha256: release.nodeSha256,
      gitCommit: release.releaseGitCommit,
      gitTree: release.releaseGitTree,
      buildArtifactSha256: release.buildArtifactSha256,
      agentCompositionFingerprint: release.agentCompositionFingerprint,
      parityProfile: release.parityProfile,
      model: release.model
    },
    selection: {
      campaignId: release.campaignId,
      selectorSha256,
      sourceLockSetSha256: state.sourceLockSetSha256,
      candidateManifestSha256: state.candidateManifestSha256,
      registryPublicKeyFingerprintSha256:
        state.registryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        state.registryRootIdentitySha256,
      releaseAuthorizationSha256:
        state.releaseAuthorizationSha256,
      releaseAuthorizationAuthorityFingerprintSha256:
        state.releaseAuthorizationAuthorityFingerprintSha256,
      precommitmentSha256: precommitment,
      entropyHex
    },
    thresholds: release.thresholds
  };
}

function selectionFragment({
  state, selectorSha256, precommitmentSha256, entropy, entropyBytes,
  precommitPublicationReceiptBytes, selectionIssuanceReceiptBytes,
  seed, selected
}) {
  const sourceTotals = Object.fromEntries(
    FINAL50_SOURCES.map((source) => [source, 0])
  );
  const offsets = { ...sourceTotals };
  const surfaceTotals = {};
  const tasks = selected.map((entry, index) => {
    const candidate = entry.candidate;
    const surface = final50SurfacePlan(
      candidate.source, seed
    )[offsets[candidate.source]++];
    sourceTotals[candidate.source] += 1;
    surfaceTotals[surface] = (surfaceTotals[surface] ?? 0) + 1;
    return {
      ordinal: index + 1,
      taskId: candidate.taskId,
      sourceTaskId: candidate.sourceTaskId,
      source: candidate.source,
      jobType: candidate.jobType,
      sourceRevision: candidate.sourceRevision,
      sourceLockSha256: candidate.sourceLockSha256,
      taskMaterialSha256: candidate.taskMaterialSha256,
      candidateRankSha256: entry.rank,
      diversityKeys: structuredClone(candidate.diversityKeys),
      jobSignature: entry.signature,
      surface,
      evaluator: structuredClone(candidate.evaluator),
      benchmarkTimeoutMs: candidate.benchmarkTimeoutMs,
      scoredAttempts: 1
    };
  });
  return {
    selection: {
      campaignId: state.release.campaignId,
      candidateManifestSha256: state.candidateManifestSha256,
      sourceLockSetSha256: state.sourceLockSetSha256,
      selectorPath: SELECTOR_PATH,
      selectorSha256,
      precommitmentSha256,
      precommitPublicationReceiptSha256:
        sha256Hex(precommitPublicationReceiptBytes),
      selectionEntropySha256: sha256Hex(entropyBytes),
      selectionIssuanceReceiptSha256:
        sha256Hex(selectionIssuanceReceiptBytes),
      registryPublicKeyFingerprintSha256:
        state.registryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        state.registryRootIdentitySha256,
      releaseAuthorizationSha256:
        state.releaseAuthorizationSha256,
      releaseAuthorizationAuthorityFingerprintSha256:
        state.releaseAuthorizationAuthorityFingerprintSha256,
      entropyHex: entropy.entropyHex,
      seedDerivation: "omega-final-50/v1",
      derivedSeedSha256: seed,
      rankingAlgorithm: "omega-final-50/rank/v1"
    },
    sourceTotals,
    surfaceTotals,
    tasks
  };
}

function loadExecutingSelectorBundle() {
  const selectorPath = fileURLToPath(import.meta.url);
  if (!selectorPath.endsWith(`${sep}tools${sep}final-50-selector.mjs`)) {
    throw new Final50SelectorError([{
      path: "selectorPath",
      message: `executing selector must be ${SELECTOR_PATH}`
    }]);
  }
  return dependencyBundle(SELECTOR_DEPENDENCIES.map((dependency) => ({
    path: dependency.path,
    bytes: readFileSync(fileURLToPath(dependency.url))
  })));
}

function loadTrustedSelectorBundle({ repositoryPath, commit, tree }) {
  const commitType = gitCatFile(repositoryPath, ["-t", commit])
    .toString("utf8").trim();
  if (commitType !== "commit") {
    throw new Error("trusted release Git commit does not resolve to a commit");
  }
  const commitBytes = gitCatFile(repositoryPath, ["-p", commit]);
  const firstLine = commitBytes.toString("utf8").split("\n", 1)[0];
  if (firstLine !== `tree ${tree}`) {
    throw new Error(
      "trusted release Git commit does not resolve to the trusted release tree"
    );
  }
  const treeType = gitCatFile(repositoryPath, ["-t", tree])
    .toString("utf8").trim();
  if (treeType !== "tree") {
    throw new Error("trusted release Git tree does not resolve to a tree");
  }
  const bundle = dependencyBundle(SELECTOR_DEPENDENCIES.map(({ path }) => ({
    path,
    bytes: gitCatFile(repositoryPath, ["blob", `${tree}:${path}`])
  })));
  const bytes = canonicalBytes(bundle);
  return { bundle, bytes, sha256: sha256Hex(bytes) };
}

function gitCatFile(repositoryPath, args) {
  try {
    return execFileSync(
      "git",
      ["--no-replace-objects", "-C", resolve(repositoryPath), "cat-file", ...args],
      {
        encoding: "buffer",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_OPTIONAL_LOCKS: "0"
        },
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
  } catch {
    throw new Error("could not resolve required objects from the trusted Git store");
  }
}

function dependencyBundle(entries) {
  return {
    protocol: DEPENDENCY_BUNDLE_PROTOCOL,
    files: [...entries]
      .sort((left, right) => compareText(left.path, right.path))
      .map(({ path, bytes }) => ({
        path,
        sha256: sha256Hex(bytes),
        bytesBase64: base64(bytes)
      }))
  };
}

function decodeCanonical(bytes, path, issues) {
  if (!isBytes(bytes)) {
    issue(issues, path, "exact canonical bytes are required");
    return undefined;
  }
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true, ignoreBOM: true
    }).decode(bytes);
    const value = JSON.parse(text);
    if (canonicalizeFinal50Json(value) !== text) {
      issue(issues, path, "JSON must use canonical encoding");
    }
    return value;
  } catch {
    issue(issues, path, "JSON is malformed");
    return undefined;
  }
}

function exact(value, fields, path, issues) {
  if (!isRecord(value)) {
    issue(issues, path, "must be an object");
    return;
  }
  const actual = Object.keys(value).sort(compareText);
  const expected = [...fields].sort(compareText);
  if (actual.length !== expected.length
    || actual.some((field, index) => field !== expected[index])) {
    issue(issues, path, `must contain exactly: ${expected.join(", ")}`);
  }
}

function bytesRequired(value, path, issues) {
  if (!isBytes(value) || value.byteLength === 0) {
    issue(issues, path, "non-empty exact bytes are required");
  }
}

function normalized(value, path, issues) {
  if (typeof value !== "string" || value.length === 0
    || value !== value.trim() || !NORMALIZED.test(value)) {
    issue(issues, path, "must be a normalized non-empty string");
  }
}

function sha(value, path, issues) {
  if (!SHA256.test(value ?? "")) {
    issue(issues, path, "must be a lowercase SHA-256");
  }
}

function isoDate(value, path, issues) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value) {
    issue(issues, path, "must be a canonical ISO-8601 timestamp");
  }
}

function issue(issues, path, message) {
  issues.push({ path, message });
}

function fail(issues) {
  if (issues.length > 0) throw new Final50SelectorError(issues);
}

function snapshotInput(value, path = "input") {
  if (isSharedBacked(value)) {
    throw new Final50SelectorError([{
      path,
      message: "SharedArrayBuffer-backed input is forbidden"
    }]);
  }
  const view = byteView(value);
  if (view !== undefined) {
    return Buffer.from(new Uint8Array(
      view.backingStore,
      view.byteOffset,
      view.byteLength
    ));
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      snapshotInput(item, `${path}.${index}`));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        snapshotInput(item, `${path}.${key}`)
      ])
    );
  }
  return value;
}

function isSharedBacked(value) {
  if (isSharedArrayBuffer(value)) return true;
  const view = byteView(value);
  return view !== undefined && isSharedArrayBuffer(view.backingStore);
}

function byteView(value) {
  if (!(value instanceof Uint8Array)) return undefined;
  try {
    // These intrinsic accessors bypass properties a Uint8Array subclass may
    // override, including a forged `.buffer` getter.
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

function canonicalBytes(value) {
  return Buffer.from(canonicalizeFinal50Json(value), "utf8");
}

function base64(value) {
  return Buffer.from(value).toString("base64");
}

function encodeMap(value) {
  return Object.fromEntries(
    Object.entries(value).map(([key, bytes]) => [key, base64(bytes)])
  );
}

function decodeIndex(bytes) {
  const issues = [];
  const budget = {
    decodedBytes: 0,
    entries: 0
  };
  const value = decodeCanonical(bytes, "artifactIndex", issues);
  exact(
    value,
    [
      "protocol",
      "releaseInputBytes",
      ...RELEASE_ARTIFACT_BYTE_FIELDS,
      "selectionArtifacts"
    ],
    "artifactIndex",
    issues
  );
  if (value?.protocol !== INDEX_PROTOCOL) {
    issue(issues, "artifactIndex.protocol", "unsupported protocol");
  }
  exact(
    value?.selectionArtifacts,
    ARTIFACT_FIELDS,
    "artifactIndex.selectionArtifacts",
    issues
  );
  const decodeField = (field) => BYTE_MAP_FIELDS.includes(field)
    ? decodeMap(
      value?.selectionArtifacts?.[field],
      `artifactIndex.selectionArtifacts.${field}`,
      issues,
      budget
    )
    : strictBase64(
      value?.selectionArtifacts?.[field],
      `artifactIndex.selectionArtifacts.${field}`,
      issues,
      budget
    );
  const result = {
    releaseInputBytes:
      strictBase64(
        value?.releaseInputBytes,
        "artifactIndex.releaseInputBytes",
        issues,
        budget
      ),
    ...Object.fromEntries(RELEASE_ARTIFACT_BYTE_FIELDS.map((field) => [
      field,
      strictBase64(value?.[field], `artifactIndex.${field}`, issues, budget)
    ])),
    selectionArtifacts: Object.fromEntries(
      ARTIFACT_FIELDS.map((field) => [field, decodeField(field)])
    )
  };
  fail(issues);
  return result;
}

function strictBase64(value, path, issues, budget) {
  if (typeof value !== "string" || value.length === 0) {
    issue(issues, path, "canonical non-empty base64 is required");
    return Buffer.alloc(0);
  }
  if (budget !== undefined
    && value.length > maxBase64Characters(MAX_ARTIFACT_INDEX_ARTIFACT_BYTES)) {
    issue(
      issues,
      path,
      `decoded artifact must not exceed ${MAX_ARTIFACT_INDEX_ARTIFACT_BYTES} bytes`
    );
    return Buffer.alloc(0);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 0 || decoded.toString("base64") !== value) {
    issue(issues, path, "canonical non-empty base64 is required");
  }
  if (budget !== undefined) {
    if (decoded.byteLength > MAX_ARTIFACT_INDEX_ARTIFACT_BYTES) {
      issue(
        issues,
        path,
        `decoded artifact must not exceed ${MAX_ARTIFACT_INDEX_ARTIFACT_BYTES} bytes`
      );
      return Buffer.alloc(0);
    }
    if (budget.decodedBytes + decoded.byteLength
      > MAX_ARTIFACT_INDEX_TOTAL_DECODED_BYTES) {
      issue(
        issues,
        path,
        "decoded artifact index exceeds the aggregate byte limit"
      );
      return Buffer.alloc(0);
    }
    budget.decodedBytes += decoded.byteLength;
  }
  return decoded;
}

function decodeMap(value, path, issues, budget) {
  if (!isRecord(value)) {
    issue(issues, path, "must be an object of canonical base64 values");
    return {};
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_ARTIFACT_INDEX_MAP_ENTRIES
    || budget.entries + entries.length > MAX_ARTIFACT_INDEX_MAP_ENTRIES) {
    issue(
      issues,
      path,
      `must contain at most ${MAX_ARTIFACT_INDEX_MAP_ENTRIES} artifact entries`
    );
    return {};
  }
  budget.entries += entries.length;
  return Object.fromEntries(
    entries.map(([key, encoded]) => [
      key, strictBase64(encoded, `${path}.${key}`, issues, budget)
    ])
  );
}

function maxBase64Characters(decodedBytes) {
  return Math.ceil(decodedBytes / 3) * 4;
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBytes(value) {
  return byteView(value) !== undefined;
}

export function deriveFinal50TrustedLauncherChildArgvSha256(childArgv) {
  if (!Array.isArray(childArgv)
    || childArgv.some((value) => typeof value !== "string")) {
    throw new TypeError("trusted launcher child argv must be a string array");
  }
  return sha256Hex(Buffer.from(
    `${FINAL50_TRUSTED_LAUNCHER_CHILD_ARGV_PROTOCOL}\n`
      + canonicalizeFinal50Json(childArgv),
    "utf8"
  ));
}

function rejectInjectedNodeExecution() {
  const issues = [];
  if (Object.prototype.hasOwnProperty.call(process.env, "NODE_OPTIONS")) {
    issue(issues, "NODE_OPTIONS", "must be absent");
  }
  if (process.execArgv.length !== 0) {
    issue(
      issues,
      "process.execArgv",
      "must be empty; Node preload and runtime flags are forbidden"
    );
  }
  if (process.env.OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD
    === undefined) {
    issue(
      issues,
      "OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD",
      "trusted launcher capability is required"
    );
  }
  failTrustedLauncher(issues);
}

function assertTrustedLauncherAttestation(
  options,
  releaseAuthorization,
  cliArgv
) {
  const issues = [];
  const environmentFd =
    process.env.OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD;
  delete process.env.OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD;
  if (options.trustedLauncherAttestationFd !== environmentFd) {
    issue(
      issues,
      "--trusted-launcher-attestation-fd",
      "must match OMEGA_FINAL50_TRUSTED_LAUNCHER_ATTESTATION_FD"
    );
  }
  if (!/^[3-9][0-9]*$/.test(environmentFd ?? "")
    || Number(environmentFd) > 1024) {
    issue(
      issues,
      "--trusted-launcher-attestation-fd",
      "must identify a bounded inherited descriptor"
    );
  }
  const descriptor = Number(environmentFd);
  let attestationBytes;
  if (issues.length === 0) {
    try {
      const status = fstatSync(descriptor);
      if (!status.isFIFO() && !status.isSocket() && !status.isFile()) {
        throw new Error(
          "descriptor is not a pipe, socket, or regular capability file"
        );
      }
      if (status.isFile() && status.size > 16 * 1024) {
        throw new Error("capability exceeds 16 KiB");
      }
      attestationBytes = readFileSync(descriptor);
      if (attestationBytes.byteLength === 0
        || attestationBytes.byteLength > 16 * 1024) {
        throw new Error("capability must contain 1 through 16384 bytes");
      }
    } catch (error) {
      issue(
        issues,
        "trustedLauncherAttestation",
        error instanceof Error ? error.message : "cannot read capability"
      );
    } finally {
      try {
        closeSync(descriptor);
      } catch {
        // The validation issue above remains the source of failure.
      }
    }
  }
  const attestation = attestationBytes === undefined
    ? undefined
    : decodeCanonical(
      attestationBytes,
      "trustedLauncherAttestation",
      issues
    );
  exact(
    attestation,
    [
      "protocol",
      "nonceHex",
      "authorizationSha256",
      "launcherSha256",
      "nodeSha256",
      "releaseGitCommit",
      "releaseGitTree",
      "selectorSha256",
      "parentPid",
      "childPid",
      "childArgvSha256"
    ],
    "trustedLauncherAttestation",
    issues
  );
  if (attestation?.protocol
    !== FINAL50_TRUSTED_LAUNCHER_ATTESTATION_PROTOCOL) {
    issue(
      issues,
      "trustedLauncherAttestation.protocol",
      "unsupported protocol"
    );
  }
  for (const field of [
    "nonceHex",
    "authorizationSha256",
    "launcherSha256",
    "nodeSha256",
    "selectorSha256",
    "childArgvSha256"
  ]) {
    sha(
      attestation?.[field],
      `trustedLauncherAttestation.${field}`,
      issues
    );
  }
  for (const field of ["releaseGitCommit", "releaseGitTree"]) {
    if (!GIT_OBJECT_ID.test(attestation?.[field] ?? "")) {
      issue(
        issues,
        `trustedLauncherAttestation.${field}`,
        "must be a Git object id"
      );
    }
  }
  if (attestation?.parentPid !== process.ppid) {
    issue(
      issues,
      "trustedLauncherAttestation.parentPid",
      "must identify the selector parent process"
    );
  }
  if (attestation?.childPid !== process.pid) {
    issue(
      issues,
      "trustedLauncherAttestation.childPid",
      "must identify this selector process"
    );
  }
  const statement = releaseAuthorization.statement;
  const expectedBindings = {
    authorizationSha256:
      releaseAuthorization.releaseAuthorizationSha256,
    launcherSha256: options.trustedLauncherSha256,
    nodeSha256: options.trustedNodeSha256,
    releaseGitCommit: options.trustedReleaseGitCommit,
    releaseGitTree: options.trustedReleaseGitTree,
    selectorSha256: options.trustedSelectorSha256,
    childArgvSha256:
      deriveFinal50TrustedLauncherChildArgvSha256(process.argv.slice(1))
  };
  for (const [field, expected] of Object.entries(expectedBindings)) {
    if (attestation?.[field] !== expected) {
      issue(
        issues,
        `trustedLauncherAttestation.${field}`,
        "must match the trusted child invocation"
      );
    }
  }
  for (const [field, actual] of [
    ["launcherSha256", options.trustedLauncherSha256],
    ["nodeSha256", options.trustedNodeSha256],
    ["releaseGitCommit", options.trustedReleaseGitCommit],
    ["releaseGitTree", options.trustedReleaseGitTree],
    ["selectorSha256", options.trustedSelectorSha256]
  ]) {
    if (statement?.[field] !== actual) {
      issue(
        issues,
        `releaseAuthorization.statement.${field}`,
        "must match the launcher-injected trusted invocation"
      );
    }
  }
  if (options.trustedNodeSha256 !== EXECUTING_NODE_SHA256) {
    issue(
      issues,
      "--trusted-node-sha256",
      "must match the exact Node executable running the selector"
    );
  }
  if (options.trustedSelectorSha256 !== EXECUTING_SELECTOR_SHA256) {
    issue(
      issues,
      "--trusted-selector-sha256",
      "must match the executing selector dependency bundle"
    );
  }
  if (cliArgv[0] !== options.command) {
    issue(
      issues,
      "trustedLauncherAttestation.childArgvSha256",
      "must bind the parsed selector command"
    );
  }
  failTrustedLauncher(issues);
}

function failTrustedLauncher(issues) {
  if (issues.length === 0) return;
  const details = issues
    .map(({ path, message }) => `- ${path}: ${message}`)
    .join("\n");
  throw new Error(
    "Final-50 trusted launcher attestation failed:\n"
      + `${details}\n`
      + "Direct and preload execution are forbidden. This inherited "
      + "capability prevents accidental invocation, but a same-user process "
      + "can forge parentage or descriptors; an OS supervisor must restrict "
      + "trusted-launcher execution."
  );
}

function usage() {
  return [
    "Usage:",
    "  node tools/final-50-selector.mjs precommit --artifact-index <file>",
    "    --trusted-launcher-sha256 <sha256> --trusted-node-sha256 <sha256>",
    "    --trusted-repository-path <path> --trusted-release-git-commit <commit>",
    "    --trusted-release-git-tree <tree> --trusted-selector-sha256 <sha256>",
    "    --release-authorization <file>",
    "    --release-authorization-authority-spki <file>",
    "    --trusted-release-authorization-authority-fingerprint-sha256 <sha256>",
    "    --trusted-launcher-attestation-fd <fd>",
    "  node tools/final-50-selector.mjs select --artifact-index <file>",
    "    --precommitment <file> --precommit-publication-receipt <file>",
    "    --selection-entropy <file> --selection-issuance-receipt <file>",
    "    --registry-public-key-spki <file>",
    "    --trusted-launcher-sha256 <sha256> --trusted-node-sha256 <sha256>",
    "    --trusted-repository-path <path> --trusted-release-git-commit <commit>",
    "    --trusted-release-git-tree <tree> --trusted-selector-sha256 <sha256>",
    "    --release-authorization <file>",
    "    --release-authorization-authority-spki <file>",
    "    --trusted-release-authorization-authority-fingerprint-sha256 <sha256>",
    "    --trusted-launcher-attestation-fd <fd>",
    "",
    "No entropy generation, registry impersonation, signing, or task execution.",
    "Direct execution is forbidden; use tools/final-50-trusted-launcher.cjs.",
    "The signed release authorization binds every release-security root."
  ].join("\n");
}

async function runCli(argv) {
  rejectInjectedNodeExecution();
  const options = parseArguments(argv);
  const inputBudget = { consumedBytes: 0 };
  const releaseAuthorizationBytes =
    await readFileChecked(
      options.releaseAuthorization,
      "release authorization",
      inputBudget
    );
  const releaseAuthorizationAuthoritySpkiBytes =
    await readFileChecked(
      options.releaseAuthorizationAuthoritySpki,
      "release authorization authority",
      inputBudget
    );
  let releaseAuthorization;
  try {
    releaseAuthorization = verifyFinal50ReleaseAuthorization({
      releaseAuthorizationBytes,
      releaseAuthorizationAuthoritySpkiBytes,
      trustedReleaseAuthorizationAuthorityFingerprintSha256:
        options
          .trustedReleaseAuthorizationAuthorityFingerprintSha256
    });
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : "release authorization failed"
    );
  }
  assertTrustedLauncherAttestation(
    options,
    releaseAuthorization,
    argv
  );
  const common = {
    ...decodeIndex(await readFileChecked(
      options.artifactIndex,
      "artifact index",
      inputBudget,
      MAX_ARTIFACT_INDEX_FILE_BYTES
    )),
    trustedRepositoryPath: options.trustedRepositoryPath,
    releaseAuthorizationBytes,
    releaseAuthorizationAuthoritySpkiBytes,
    trustedReleaseAuthorizationAuthorityFingerprintSha256:
      options.trustedReleaseAuthorizationAuthorityFingerprintSha256
  };
  const output = options.command === "precommit"
    ? await createFinal50PrecommitmentEvidence(common)
    : await createFinal50SelectionEvidence({
      ...common,
      precommitmentArtifactBytes:
        await readFileChecked(
          options.precommitment,
          "precommitment artifact",
          inputBudget
        ),
      precommitPublicationReceiptBytes:
        await readFileChecked(
          options.precommitPublicationReceipt,
          "precommit publication receipt",
          inputBudget
        ),
      selectionEntropyBytes:
        await readFileChecked(
          options.selectionEntropy,
          "selection entropy",
          inputBudget
        ),
      selectionIssuanceReceiptBytes:
        await readFileChecked(
          options.selectionIssuanceReceipt,
          "selection issuance receipt",
          inputBudget
        ),
      registryPublicKeySpkiBytes:
        await readFileChecked(
          options.registryPublicKeySpki,
          "registry public key",
          inputBudget
        )
    });
  process.stdout.write(canonicalizeFinal50Json(output));
}

function parseArguments(argv) {
  const command = argv[0];
  if (!["precommit", "select"].includes(command)) {
    throw new Error("CLI argument error: command must be precommit or select");
  }
  const required = [
    "--artifact-index",
    "--trusted-launcher-sha256", "--trusted-node-sha256",
    "--trusted-selector-sha256",
    "--trusted-release-git-commit", "--trusted-release-git-tree",
    "--trusted-repository-path",
    "--release-authorization",
    "--release-authorization-authority-spki",
    "--trusted-release-authorization-authority-fingerprint-sha256",
    "--trusted-launcher-attestation-fd",
    ...(command === "select" ? [
      "--precommitment", "--precommit-publication-receipt",
      "--selection-entropy", "--selection-issuance-receipt",
      "--registry-public-key-spki"
    ] : [])
  ];
  const values = {};
  for (let index = 1; index < argv.length; index += 2) {
    const option = argv[index];
    if (!required.includes(option)) {
      throw new Error(`CLI argument error: unknown option ${option}`);
    }
    if (argv[index + 1] === undefined) {
      throw new Error(`CLI argument error: ${option} needs a value`);
    }
    if (values[option] !== undefined) {
      throw new Error(`CLI argument error: duplicate option ${option}`);
    }
    values[option] = argv[index + 1];
  }
  for (const option of required) {
    if (values[option] === undefined) {
      throw new Error(`CLI argument error: missing ${option}`);
    }
  }
  return {
    command,
    artifactIndex: values["--artifact-index"],
    trustedLauncherSha256: values["--trusted-launcher-sha256"],
    trustedNodeSha256: values["--trusted-node-sha256"],
    trustedSelectorSha256: values["--trusted-selector-sha256"],
    trustedReleaseGitCommit: values["--trusted-release-git-commit"],
    trustedReleaseGitTree: values["--trusted-release-git-tree"],
    trustedRepositoryPath: values["--trusted-repository-path"],
    releaseAuthorization: values["--release-authorization"],
    releaseAuthorizationAuthoritySpki:
      values["--release-authorization-authority-spki"],
    trustedReleaseAuthorizationAuthorityFingerprintSha256:
      values[
        "--trusted-release-authorization-authority-fingerprint-sha256"
      ],
    trustedLauncherAttestationFd:
      values["--trusted-launcher-attestation-fd"],
    precommitment: values["--precommitment"],
    precommitPublicationReceipt:
      values["--precommit-publication-receipt"],
    selectionEntropy: values["--selection-entropy"],
    selectionIssuanceReceipt: values["--selection-issuance-receipt"],
    registryPublicKeySpki: values["--registry-public-key-spki"]
  };
}

async function readFileChecked(
  path,
  label,
  budget,
  maximumBytes = MAX_SELECTOR_CLI_INPUT_FILE_BYTES
) {
  let file;
  try {
    file = await open(path, "r");
    const before = await file.stat();
    if (!before.isFile()) {
      throw new Error(`${label} must be a regular file`);
    }
    if (!Number.isSafeInteger(before.size) || before.size > maximumBytes) {
      throw new Error(`${label} exceeds the per-file byte limit`);
    }
    if (budget.consumedBytes + before.size > MAX_SELECTOR_CLI_TOTAL_INPUT_BYTES) {
      throw new Error("selector inputs exceed the aggregate byte limit");
    }
    budget.consumedBytes += before.size;
    const bytes = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.byteLength - offset,
        offset
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== before.size || after.size !== before.size) {
      throw new Error(`${label} changed while being read`);
    }
    return bytes;
  } catch (error) {
    const message = error instanceof Error ? error.message : "cannot read";
    throw new Error(`CLI input error: ${message}`);
  } finally {
    if (file !== undefined) await file.close();
  }
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}

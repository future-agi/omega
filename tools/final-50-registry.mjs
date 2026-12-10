import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as signMessage,
  verify as verifySignature
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { TextDecoder } from "node:util";

import {
  canonicalizeFinal50Json,
  deriveFinal50Precommitment,
  sha256Hex
} from "./final-50-release-gate/final50-validator.mjs";

const PRECOMMIT_PROTOCOL = "omega-final-50-selector-precommitment/v1";
const PRECOMMIT_RECEIPT_PROTOCOL =
  "omega-final-50-precommit-publication-receipt/v1";
const ISSUANCE_RECEIPT_PROTOCOL =
  "omega-final-50-selection-issuance-receipt/v1";
const ENTROPY_PROTOCOL = "omega-final-50-selection-entropy/v2";
const PUBLICATION_STATE_PROTOCOL =
  "omega-final-50-registry-publication-state/v1";
const ISSUANCE_STATE_PROTOCOL =
  "omega-final-50-registry-issuance-state/v1";
const ROOT_IDENTITY_PROTOCOL =
  "omega-final-50-registry-root-identity/v1";
const ROOT_ANCHOR_KEY_PROTOCOL =
  "omega-final-50-registry-root-anchor-key/v1";
const CAMPAIGN_CLAIM_KEY_PROTOCOL =
  "omega-final-50-registry-parent-campaign-claim-key/v1";
const ROOT_IDENTITY_FILE = ".final50-registry-root.json";
const SELECTOR_DEPENDENCY_BUNDLE_PROTOCOL =
  "omega-final-50-selector-dependency-bundle/v1";
const ENTROPY_TRUST_BOUNDARY =
  "signed-precommit-and-single-issuance-registry/v1";
const SELECTOR_PATH = "tools/final-50-selector.mjs";
const SELECTOR_DEPENDENCY_PATHS = [
  "tools/final-50-release-gate/final50-validator.mjs",
  SELECTOR_PATH
];
const SHA256 = /^[0-9a-f]{64}$/;
const GIT_OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const UNSIGNED_DECIMAL = /^(0|[1-9][0-9]*)$/;
const NORMALIZED = /^[a-z0-9][a-z0-9._+/:@-]*$/i;
const MAX_NORMALIZED_LENGTH = 128;
const MAX_REGISTRY_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_DEPTH = 16;
const PRECOMMIT_FIELDS = [
  "protocol", "releaseInput", "selectorPath", "selectorSha256",
  "selectorDependencyClosure", "sourceLockSetSha256",
  "candidateManifestSha256", "precommitmentSha256",
  "entropyTrustBoundary", "registryPublicKeyFingerprintSha256",
  "registryRootIdentitySha256",
  "releaseAuthorizationSha256",
  "releaseAuthorizationAuthorityFingerprintSha256"
];
const RECEIPT_FIELDS = ["protocol", "statement", "signature"];
const PUBLICATION_STATEMENT_FIELDS = [
  "campaignId", "precommitmentSha256", "precommitmentArtifactSha256",
  "publishedAt", "publisher", "registryKeyFingerprintSha256",
  "registryRootIdentitySha256"
];
const ISSUANCE_STATEMENT_FIELDS = [
  "campaignId", "precommitmentSha256",
  "precommitPublicationReceiptSha256", "selectionEntropySha256",
  "issuanceSequence", "consumedAt", "registryKeyFingerprintSha256",
  "registryRootIdentitySha256"
];
const RELEASE_INPUT_FIELDS = [
  "campaignId", "launcherSha256", "nodeSha256",
  "releaseGitCommit", "releaseGitTree",
  "buildArtifactSha256", "agentCompositionFingerprint", "parityProfile",
  "model", "policySha256", "thresholds"
];
const SELECTOR_DEPENDENCY_CLOSURE_FIELDS = ["protocol", "files"];
const SELECTOR_DEPENDENCY_FILE_FIELDS = [
  "path", "sha256", "bytesBase64"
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
const ROOT_IDENTITY_STATEMENT_FIELDS = [
  "registryKeyFingerprintSha256", "rootDevice", "rootInode",
  "rootNonceHex", "rootRealPath"
];
const REGISTRY_INIT_FIELDS = [
  "registryDirectory", "registryPrivateKeyPkcs8Bytes",
  "registryPublicKeySpkiBytes",
  "trustedRegistryPublicKeyFingerprintSha256"
];
const PUBLISH_INPUT_FIELDS = [
  "precommitmentArtifactBytes", "publisher"
];
const ISSUE_INPUT_FIELDS = [
  "precommitmentArtifactBytes", "precommitPublicationReceiptBytes",
  "issuer"
];
const PUBLICATION_STATE_FIELDS = [
  "protocol", "campaignId", "precommitmentSha256",
  "precommitmentArtifactSha256", "precommitPublicationReceiptSha256",
  "precommitPublicationReceiptBase64",
  "registryKeyFingerprintSha256", "registryRootIdentitySha256"
];
const ISSUANCE_STATE_FIELDS = [
  "protocol", "campaignId", "precommitmentSha256",
  "precommitPublicationReceiptSha256", "selectionEntropySha256",
  "selectionEntropyBase64", "selectionIssuanceReceiptSha256",
  "selectionIssuanceReceiptBase64", "registryKeyFingerprintSha256",
  "registryRootIdentitySha256"
];
const ENTROPY_FIELDS = [
  "protocol", "campaignId", "precommitmentSha256", "entropyHex",
  "precommitPublicationReceiptSha256", "issuanceSequence", "issuedAt",
  "issuer"
];
const registryHandles = new WeakMap();

export class Final50RegistryError extends Error {
  constructor(issues) {
    const stable = issues.map(({ path, message }) => ({ path, message }));
    super(`Final-50 registry operation failed:\n${stable
      .map(({ path, message }) => `- ${path}: ${message}`).join("\n")}`);
    this.name = "Final50RegistryError";
    this.issues = stable;
  }
}

export async function createFinal50Registry(input) {
  const snapshot = snapshotInput(input);
  const issues = [];
  exact(snapshot, REGISTRY_INIT_FIELDS, "input", issues);
  validateDirectory(snapshot.registryDirectory, issues);
  const keys = loadSigningKeys(snapshot, issues);
  fail(issues);

  const registryDirectory = resolve(snapshot.registryDirectory);
  await mkdir(registryDirectory, {
    recursive: true,
    mode: 0o700
  });
  const rootIdentity = await initializeRegistryRoot(
    registryDirectory,
    keys
  );

  const state = Object.freeze({
    registryDirectory,
    keys,
    rootIdentity
  });
  await assertRegistryRoot(state);
  const handle = {
    registryRootIdentitySha256: rootIdentity.identitySha256,
    publishFinal50Precommitment(inputValue) {
      return publishWithRegistry(state, inputValue);
    },
    issueFinal50SelectionEntropy(inputValue) {
      return issueWithRegistry(state, inputValue);
    }
  };
  registryHandles.set(handle, state);
  return Object.freeze(handle);
}

export async function publishFinal50Precommitment(registry, input) {
  return publishWithRegistry(requireRegistryHandle(registry), input);
}

export async function issueFinal50SelectionEntropy(registry, input) {
  return issueWithRegistry(requireRegistryHandle(registry), input);
}

async function publishWithRegistry(registry, input) {
  const snapshot = snapshotInput(input);
  await assertRegistryRoot(registry);
  const issues = [];
  exact(snapshot, PUBLISH_INPUT_FIELDS, "input", issues);
  const precommit = decodeCanonical(
    snapshot.precommitmentArtifactBytes,
    "precommitmentArtifact",
    issues
  );
  validatePrecommit(precommit, issues);
  if (precommit?.registryPublicKeyFingerprintSha256
    !== registry.keys.fingerprint) {
    issue(
      issues,
      "precommitmentArtifact.registryPublicKeyFingerprintSha256",
      "must match the externally trusted registry key fingerprint"
    );
  }
  if (precommit?.registryRootIdentitySha256
    !== registry.rootIdentity.identitySha256) {
    issue(
      issues,
      "precommitmentArtifact.registryRootIdentitySha256",
      "must match the initialized registry-root identity"
    );
  }
  normalized(snapshot.publisher, "publisher", issues);
  fail(issues);

  const campaignId = precommit.releaseInput.campaignId;
  const statePath = campaignStatePath(
    registry.registryDirectory,
    "publication",
    campaignId
  );
  const claim = await beginCampaignClaim({
    registry,
    kind: "publication",
    campaignId,
    rootStatePath: statePath,
    field: "precommitPublicationReceipt",
    existsMessage: "campaign already has a published precommitment"
  });
  let receiptBytes;
  try {
    const publishedAt = registryTimestamp("publishedAt");
    const statement = {
      campaignId,
      precommitmentSha256: precommit.precommitmentSha256,
      precommitmentArtifactSha256:
        sha256Hex(snapshot.precommitmentArtifactBytes),
      publishedAt,
      publisher: snapshot.publisher,
      registryKeyFingerprintSha256: registry.keys.fingerprint,
      registryRootIdentitySha256:
        registry.rootIdentity.identitySha256
    };
    receiptBytes = signedReceiptBytes(
      PRECOMMIT_RECEIPT_PROTOCOL,
      statement,
      registry.keys
    );
    const publicationStateBytes = canonicalBytes({
      protocol: PUBLICATION_STATE_PROTOCOL,
      campaignId: statement.campaignId,
      precommitmentSha256: statement.precommitmentSha256,
      precommitmentArtifactSha256:
        statement.precommitmentArtifactSha256,
      precommitPublicationReceiptSha256: sha256Hex(receiptBytes),
      precommitPublicationReceiptBase64: receiptBytes.toString("base64"),
      registryKeyFingerprintSha256: registry.keys.fingerprint,
      registryRootIdentitySha256:
        registry.rootIdentity.identitySha256
    });
    await writeCampaignClaimCopy(
      claim.handle,
      publicationStateBytes,
      "precommitPublicationReceipt"
    );
    await assertRegistryRoot(registry);
    await writeExclusive(
      statePath,
      publicationStateBytes,
      "precommitPublicationReceipt",
      "campaign already has a published precommitment",
      () => assertRegistryRoot(registry)
    );
  } finally {
    await claim.handle.close();
  }
  await assertRegistryRoot(registry);
  await readCampaignStateCopies({
    registry,
    kind: "publication",
    campaignId,
    rootStatePath: statePath,
    field: "precommitPublicationReceipt"
  });
  return Buffer.from(receiptBytes);
}

async function issueWithRegistry(registry, input) {
  const snapshot = snapshotInput(input);
  await assertRegistryRoot(registry);
  const issues = [];
  exact(snapshot, ISSUE_INPUT_FIELDS, "input", issues);
  const precommit = decodeCanonical(
    snapshot.precommitmentArtifactBytes,
    "precommitmentArtifact",
    issues
  );
  validatePrecommit(precommit, issues);
  const publication = decodeCanonical(
    snapshot.precommitPublicationReceiptBytes,
    "precommitPublicationReceipt",
    issues
  );
  validatePublicationReceipt(publication, registry.keys, issues);
  normalized(snapshot.issuer, "issuer", issues);
  validateIssueBindings(
    snapshot,
    precommit,
    publication,
    registry,
    issues
  );
  fail(issues);

  const campaignId = precommit.releaseInput.campaignId;
  const publicationPath = campaignStatePath(
    registry.registryDirectory,
    "publication",
    campaignId
  );
  const storedPublication = await readCampaignStateCopies({
    registry,
    kind: "publication",
    campaignId,
    rootStatePath: publicationPath,
    field: "precommitPublicationReceipt"
  });
  validateStoredPublication(
    storedPublication.rootBytes,
    snapshot,
    precommit,
    publication,
    registry
  );
  validateStoredPublication(
    storedPublication.claimBytes,
    snapshot,
    precommit,
    publication,
    registry
  );

  const issuancePath = campaignStatePath(
    registry.registryDirectory,
    "issuance",
    campaignId
  );
  const claim = await beginCampaignClaim({
    registry,
    kind: "issuance",
    campaignId,
    rootStatePath: issuancePath,
    field: "selectionIssuanceReceipt",
    existsMessage: "campaign selection entropy is already consumed"
  });
  let selectionEntropyBytes;
  let receiptBytes;
  try {
    const issuedAt = registryTimestamp(
      "issuedAt",
      publication.statement.publishedAt
    );
    const entropyBytes = generateEntropyBytes();
    const entropy = {
      protocol: ENTROPY_PROTOCOL,
      campaignId,
      precommitmentSha256: precommit.precommitmentSha256,
      entropyHex: entropyBytes.toString("hex"),
      precommitPublicationReceiptSha256:
        sha256Hex(snapshot.precommitPublicationReceiptBytes),
      issuanceSequence: 1,
      issuedAt,
      issuer: snapshot.issuer
    };
    selectionEntropyBytes = canonicalBytes(entropy);
    const consumedAt = registryTimestamp("consumedAt", issuedAt);
    const statement = {
      campaignId,
      precommitmentSha256: precommit.precommitmentSha256,
      precommitPublicationReceiptSha256:
        sha256Hex(snapshot.precommitPublicationReceiptBytes),
      selectionEntropySha256: sha256Hex(selectionEntropyBytes),
      issuanceSequence: 1,
      consumedAt,
      registryKeyFingerprintSha256: registry.keys.fingerprint,
      registryRootIdentitySha256:
        registry.rootIdentity.identitySha256
    };
    receiptBytes = signedReceiptBytes(
      ISSUANCE_RECEIPT_PROTOCOL,
      statement,
      registry.keys
    );
    const issuanceStateBytes = canonicalBytes({
      protocol: ISSUANCE_STATE_PROTOCOL,
      campaignId,
      precommitmentSha256: precommit.precommitmentSha256,
      precommitPublicationReceiptSha256:
        statement.precommitPublicationReceiptSha256,
      selectionEntropySha256: statement.selectionEntropySha256,
      selectionEntropyBase64: selectionEntropyBytes.toString("base64"),
      selectionIssuanceReceiptSha256: sha256Hex(receiptBytes),
      selectionIssuanceReceiptBase64: receiptBytes.toString("base64"),
      registryKeyFingerprintSha256: registry.keys.fingerprint,
      registryRootIdentitySha256:
        registry.rootIdentity.identitySha256
    });
    await writeCampaignClaimCopy(
      claim.handle,
      issuanceStateBytes,
      "selectionIssuanceReceipt"
    );
    await assertRegistryRoot(registry);
    await writeExclusive(
      issuancePath,
      issuanceStateBytes,
      "selectionIssuanceReceipt",
      "campaign selection entropy is already consumed",
      () => assertRegistryRoot(registry)
    );
  } finally {
    await claim.handle.close();
  }
  await assertRegistryRoot(registry);
  await readCampaignStateCopies({
    registry,
    kind: "issuance",
    campaignId,
    rootStatePath: issuancePath,
    field: "selectionIssuanceReceipt"
  });
  return {
    selectionEntropyBytes: Buffer.from(selectionEntropyBytes),
    selectionIssuanceReceiptBytes: Buffer.from(receiptBytes)
  };
}

/*
 * Parent claims and root state are independent durability copies. Removing
 * both is a storage compromise outside this file-backed registry boundary.
 */
async function beginCampaignClaim({
  registry,
  kind,
  campaignId,
  rootStatePath,
  field,
  existsMessage
}) {
  const claimPath = campaignClaimPath(registry, kind, campaignId);
  const existing = await readCampaignStateCopiesOptional({
    registry,
    kind,
    campaignId,
    rootStatePath,
    claimPath
  });
  if (existing.rootBytes !== undefined
    || existing.claimBytes !== undefined) {
    if (existing.rootBytes !== undefined
      && existing.claimBytes !== undefined) {
      validateCampaignStateCopies(
        existing.rootBytes,
        existing.claimBytes,
        kind,
        campaignId,
        registry
      );
      throw new Final50RegistryError([{ path: field, message: existsMessage }]);
    }
    throw incompleteCampaignStateError(field);
  }

  const handle = await openExclusive(claimPath, field, existsMessage);
  try {
    await handle.sync();
    await syncDirectory(dirname(claimPath), field);
    await assertRegistryRoot(registry);
    const unexpectedRootState = await readOptionalFileNoFollow(
      rootStatePath,
      field
    );
    if (unexpectedRootState !== undefined) {
      throw incompleteCampaignStateError(field);
    }
    return { claimPath, handle };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function readCampaignStateCopies({
  registry,
  kind,
  campaignId,
  rootStatePath,
  field
}) {
  const claimPath = campaignClaimPath(registry, kind, campaignId);
  const copies = await readCampaignStateCopiesOptional({
    registry,
    kind,
    campaignId,
    rootStatePath,
    claimPath
  });
  if (copies.rootBytes === undefined || copies.claimBytes === undefined) {
    throw incompleteCampaignStateError(field);
  }
  validateCampaignStateCopies(
    copies.rootBytes,
    copies.claimBytes,
    kind,
    campaignId,
    registry
  );
  return copies;
}

async function readCampaignStateCopiesOptional({
  registry,
  rootStatePath,
  claimPath
}) {
  await assertRegistryRoot(registry);
  const rootBytes = await readOptionalFileNoFollow(
    rootStatePath,
    "registryRootCampaignState"
  );
  const claimBytes = await readOptionalFileNoFollow(
    claimPath,
    "registryParentCampaignClaim"
  );
  await assertRegistryRoot(registry);
  return { rootBytes, claimBytes };
}

function validateCampaignStateCopies(
  rootBytes,
  claimBytes,
  kind,
  campaignId,
  registry
) {
  validateCampaignStateCopy(
    rootBytes,
    kind,
    campaignId,
    registry,
    "registryRootCampaignState"
  );
  validateCampaignStateCopy(
    claimBytes,
    kind,
    campaignId,
    registry,
    "registryParentCampaignClaim"
  );
  if (!rootBytes.equals(claimBytes)) {
    throw new Final50RegistryError([{
      path: "registryCampaignState",
      message: "root state and parent claim must be byte-identical"
    }]);
  }
}

function validateCampaignStateCopy(
  bytes,
  kind,
  campaignId,
  registry,
  path
) {
  const issues = [];
  const state = decodeCanonical(bytes, path, issues);
  const fields = kind === "publication"
    ? PUBLICATION_STATE_FIELDS
    : ISSUANCE_STATE_FIELDS;
  const protocol = kind === "publication"
    ? PUBLICATION_STATE_PROTOCOL
    : ISSUANCE_STATE_PROTOCOL;
  exact(state, fields, path, issues);
  if (state?.protocol !== protocol) {
    issue(issues, `${path}.protocol`, "unsupported protocol");
  }
  normalized(state?.campaignId, `${path}.campaignId`, issues);
  if (state?.campaignId !== campaignId) {
    issue(issues, `${path}.campaignId`, "does not match the claimed campaign");
  }
  if (state?.registryKeyFingerprintSha256
    !== registry.keys.fingerprint) {
    issue(
      issues,
      `${path}.registryKeyFingerprintSha256`,
      "does not match the initialized registry signing key"
    );
  }
  if (state?.registryRootIdentitySha256
    !== registry.rootIdentity.identitySha256) {
    issue(
      issues,
      `${path}.registryRootIdentitySha256`,
      "does not match the initialized registry-root identity"
    );
  }
  if (kind === "publication") {
    validatePublicationStateCopy(state, path, registry, issues);
  } else {
    validateIssuanceStateCopy(state, path, registry, issues);
  }
  fail(issues);
}

function validatePublicationStateCopy(state, path, registry, issues) {
  for (const field of [
    "precommitmentSha256",
    "precommitmentArtifactSha256",
    "precommitPublicationReceiptSha256",
    "registryKeyFingerprintSha256",
    "registryRootIdentitySha256"
  ]) {
    sha(state?.[field], `${path}.${field}`, issues);
  }
  const receiptBytes = strictBase64(
    state?.precommitPublicationReceiptBase64,
    `${path}.precommitPublicationReceiptBase64`,
    issues
  );
  if (receiptBytes.byteLength > 0
    && sha256Hex(receiptBytes)
      !== state?.precommitPublicationReceiptSha256) {
    issue(
      issues,
      `${path}.precommitPublicationReceiptSha256`,
      "must bind the persisted publication receipt"
    );
  }
  const receipt = decodeCanonical(
    receiptBytes,
    `${path}.precommitPublicationReceipt`,
    issues
  );
  validatePublicationReceipt(receipt, registry.keys, issues);
  if (receipt?.statement?.campaignId !== state?.campaignId
    || receipt?.statement?.precommitmentSha256
      !== state?.precommitmentSha256
    || receipt?.statement?.precommitmentArtifactSha256
      !== state?.precommitmentArtifactSha256
    || receipt?.statement?.registryKeyFingerprintSha256
      !== state?.registryKeyFingerprintSha256
    || receipt?.statement?.registryRootIdentitySha256
      !== state?.registryRootIdentitySha256) {
    issue(
      issues,
      `${path}.precommitPublicationReceipt`,
      "does not bind the persisted publication state"
    );
  }
}

function validateIssuanceStateCopy(state, path, registry, issues) {
  for (const field of [
    "precommitmentSha256",
    "precommitPublicationReceiptSha256",
    "selectionEntropySha256",
    "selectionIssuanceReceiptSha256",
    "registryKeyFingerprintSha256",
    "registryRootIdentitySha256"
  ]) {
    sha(state?.[field], `${path}.${field}`, issues);
  }
  const entropyBytes = strictBase64(
    state?.selectionEntropyBase64,
    `${path}.selectionEntropyBase64`,
    issues
  );
  const receiptBytes = strictBase64(
    state?.selectionIssuanceReceiptBase64,
    `${path}.selectionIssuanceReceiptBase64`,
    issues
  );
  if (entropyBytes.byteLength > 0
    && sha256Hex(entropyBytes) !== state?.selectionEntropySha256) {
    issue(
      issues,
      `${path}.selectionEntropySha256`,
      "must bind the persisted selection entropy"
    );
  }
  if (receiptBytes.byteLength > 0
    && sha256Hex(receiptBytes)
      !== state?.selectionIssuanceReceiptSha256) {
    issue(
      issues,
      `${path}.selectionIssuanceReceiptSha256`,
      "must bind the persisted issuance receipt"
    );
  }
  const entropy = decodeCanonical(
    entropyBytes,
    `${path}.selectionEntropy`,
    issues
  );
  const receipt = decodeCanonical(
    receiptBytes,
    `${path}.selectionIssuanceReceipt`,
    issues
  );
  validateEntropyArtifact(entropy, issues);
  validateIssuanceReceipt(receipt, registry.keys, issues);
  if (entropy?.campaignId !== state?.campaignId
    || entropy?.precommitmentSha256 !== state?.precommitmentSha256
    || entropy?.precommitPublicationReceiptSha256
      !== state?.precommitPublicationReceiptSha256
    || receipt?.statement?.campaignId !== state?.campaignId
    || receipt?.statement?.precommitmentSha256
      !== state?.precommitmentSha256
    || receipt?.statement?.precommitPublicationReceiptSha256
      !== state?.precommitPublicationReceiptSha256
    || receipt?.statement?.selectionEntropySha256
      !== state?.selectionEntropySha256
    || receipt?.statement?.registryKeyFingerprintSha256
      !== state?.registryKeyFingerprintSha256
    || receipt?.statement?.registryRootIdentitySha256
      !== state?.registryRootIdentitySha256) {
    issue(
      issues,
      `${path}.selectionIssuanceReceipt`,
      "does not bind the persisted issuance state"
    );
  }
  const issuedAt = Date.parse(entropy?.issuedAt ?? "");
  const consumedAt = Date.parse(receipt?.statement?.consumedAt ?? "");
  if (Number.isFinite(issuedAt) && Number.isFinite(consumedAt)
    && consumedAt < issuedAt) {
    issue(
      issues,
      `${path}.selectionIssuanceReceipt.statement.consumedAt`,
      "must not precede entropy issuance"
    );
  }
}

function validateEntropyArtifact(entropy, issues) {
  exact(entropy, ENTROPY_FIELDS, "selectionEntropy", issues);
  if (entropy?.protocol !== ENTROPY_PROTOCOL) {
    issue(issues, "selectionEntropy.protocol", "unsupported protocol");
  }
  normalized(entropy?.campaignId, "selectionEntropy.campaignId", issues);
  sha(
    entropy?.precommitmentSha256,
    "selectionEntropy.precommitmentSha256",
    issues
  );
  sha(entropy?.entropyHex, "selectionEntropy.entropyHex", issues);
  if (/^0{64}$/.test(entropy?.entropyHex ?? "")) {
    issue(issues, "selectionEntropy.entropyHex", "must not be all zeroes");
  }
  sha(
    entropy?.precommitPublicationReceiptSha256,
    "selectionEntropy.precommitPublicationReceiptSha256",
    issues
  );
  if (entropy?.issuanceSequence !== 1) {
    issue(
      issues,
      "selectionEntropy.issuanceSequence",
      "must be the first and only issuance"
    );
  }
  isoDate(entropy?.issuedAt, "selectionEntropy.issuedAt", issues);
  normalized(entropy?.issuer, "selectionEntropy.issuer", issues);
}

function validateIssuanceReceipt(receipt, keys, issues) {
  exact(receipt, RECEIPT_FIELDS, "selectionIssuanceReceipt", issues);
  if (receipt?.protocol !== ISSUANCE_RECEIPT_PROTOCOL) {
    issue(
      issues,
      "selectionIssuanceReceipt.protocol",
      "unsupported protocol"
    );
  }
  exact(
    receipt?.statement,
    ISSUANCE_STATEMENT_FIELDS,
    "selectionIssuanceReceipt.statement",
    issues
  );
  const statement = receipt?.statement;
  normalized(
    statement?.campaignId,
    "selectionIssuanceReceipt.statement.campaignId",
    issues
  );
  for (const field of [
    "precommitmentSha256",
    "precommitPublicationReceiptSha256",
    "selectionEntropySha256",
    "registryKeyFingerprintSha256",
    "registryRootIdentitySha256"
  ]) {
    sha(
      statement?.[field],
      `selectionIssuanceReceipt.statement.${field}`,
      issues
    );
  }
  if (statement?.issuanceSequence !== 1) {
    issue(
      issues,
      "selectionIssuanceReceipt.statement.issuanceSequence",
      "must be the first and only issuance"
    );
  }
  isoDate(
    statement?.consumedAt,
    "selectionIssuanceReceipt.statement.consumedAt",
    issues
  );
  verifyReceiptSignature(
    receipt,
    "selectionIssuanceReceipt",
    keys?.publicKey,
    issues
  );
}

async function writeCampaignClaimCopy(handle, bytes, field) {
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch {
    throw new Final50RegistryError([{
      path: field,
      message: "could not durably persist the parent campaign claim"
    }]);
  }
}

function incompleteCampaignStateError(field) {
  return new Final50RegistryError([{
    path: field,
    message:
      "campaign claim/state is incomplete; the operation remains consumed"
  }]);
}

function registryTimestamp(path, notBefore) {
  let timestamp;
  try {
    const now = Date.now();
    if (!Number.isFinite(now)) throw new Error("non-finite clock");
    timestamp = new Date(now).toISOString();
  } catch {
    throw new Final50RegistryError([{
      path,
      message: "registry clock did not produce a canonical timestamp"
    }]);
  }
  if (notBefore !== undefined
    && Date.parse(timestamp) < Date.parse(notBefore)) {
    throw new Final50RegistryError([{
      path,
      message: "registry clock moved backward"
    }]);
  }
  return timestamp;
}

function validatePrecommit(value, issues) {
  exact(value, PRECOMMIT_FIELDS, "precommitmentArtifact", issues);
  if (!isRecord(value)) return;
  if (value.protocol !== PRECOMMIT_PROTOCOL) {
    issue(issues, "precommitmentArtifact.protocol", "unsupported protocol");
  }
  validateReleaseInput(value.releaseInput, issues);
  if (value.selectorPath !== SELECTOR_PATH) {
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
    sha(value[field], `precommitmentArtifact.${field}`, issues);
  }
  validateSelectorDependencyClosure(
    value.selectorDependencyClosure,
    value.selectorSha256,
    issues
  );
  if (value.entropyTrustBoundary !== ENTROPY_TRUST_BOUNDARY) {
    issue(
      issues,
      "precommitmentArtifact.entropyTrustBoundary",
      `must be exactly ${ENTROPY_TRUST_BOUNDARY}`
    );
  }
  const release = value.releaseInput ?? {};
  const recomputed = deriveFinal50Precommitment({
    selection: {
      campaignId: release.campaignId,
      selectorSha256: value.selectorSha256,
      sourceLockSetSha256: value.sourceLockSetSha256,
      candidateManifestSha256: value.candidateManifestSha256,
      registryPublicKeyFingerprintSha256:
        value.registryPublicKeyFingerprintSha256,
      registryRootIdentitySha256:
        value.registryRootIdentitySha256,
      releaseAuthorizationSha256:
        value.releaseAuthorizationSha256,
      releaseAuthorizationAuthorityFingerprintSha256:
        value.releaseAuthorizationAuthorityFingerprintSha256
    },
    release: {
      launcherSha256: release.launcherSha256,
      nodeSha256: release.nodeSha256,
      gitCommit: release.releaseGitCommit,
      gitTree: release.releaseGitTree,
      buildArtifactSha256: release.buildArtifactSha256,
      agentCompositionFingerprint:
        release.agentCompositionFingerprint,
      parityProfile: release.parityProfile,
      model: release.model
    },
    policy: {
      sha256: release.policySha256
    },
    thresholds: release.thresholds
  });
  if (value.precommitmentSha256 !== recomputed) {
    issue(
      issues,
      "precommitmentArtifact.precommitmentSha256",
      "does not recompute from the complete canonical release claim"
    );
  }
}

function validateReleaseInput(value, issues) {
  exact(
    value,
    RELEASE_INPUT_FIELDS,
    "precommitmentArtifact.releaseInput",
    issues
  );
  if (!isRecord(value)) return;
  normalized(
    value.campaignId,
    "precommitmentArtifact.releaseInput.campaignId",
    issues
  );
  for (const field of ["releaseGitCommit", "releaseGitTree"]) {
    if (!GIT_OBJECT_ID.test(value[field] ?? "")) {
      issue(
        issues,
        `precommitmentArtifact.releaseInput.${field}`,
        "must be a Git object id"
      );
    }
  }
  for (const field of [
    "launcherSha256",
    "nodeSha256",
    "buildArtifactSha256",
    "agentCompositionFingerprint",
    "policySha256"
  ]) {
    sha(
      value[field],
      `precommitmentArtifact.releaseInput.${field}`,
      issues
    );
  }
  validateParityProfile(value.parityProfile, issues);
  validateModel(value.model, issues);
  validateThresholds(value.thresholds, issues);
}

function validateParityProfile(value, issues) {
  const path = "precommitmentArtifact.releaseInput.parityProfile";
  exact(value, PARITY_FIELDS, path, issues);
  if (!isRecord(value)) return;
  const fixed = {
    profileId: "alpha-parity-v1",
    controllerReceiptProtocol: "omega-alpha-parity-receipt/v4",
    approvalMode: "frozen-policy",
    durabilityBackend: "task-scoped",
    rsiEnabled: false
  };
  for (const [field, expected] of Object.entries(fixed)) {
    if (value[field] !== expected) {
      issue(
        issues,
        `${path}.${field}`,
        `must equal ${JSON.stringify(expected)}`
      );
    }
  }
  sha(value.toolInventorySha256, `${path}.toolInventorySha256`, issues);
}

function validateModel(value, issues) {
  const path = "precommitmentArtifact.releaseInput.model";
  exact(value, MODEL_FIELDS, path, issues);
  if (!isRecord(value)) return;
  for (const field of ["provider", "model", "authRoute"]) {
    normalized(value[field], `${path}.${field}`, issues);
  }
  sha(value.configSha256, `${path}.configSha256`, issues);
}

function validateThresholds(value, issues) {
  const path = "precommitmentArtifact.releaseInput.thresholds";
  exact(value, THRESHOLD_FIELDS, path, issues);
  if (!isRecord(value)) return;
  if (!Number.isInteger(value.minimumHeadlinePasses)
    || value.minimumHeadlinePasses < 40
    || value.minimumHeadlinePasses > 50) {
    issue(
      issues,
      `${path}.minimumHeadlinePasses`,
      "must be an integer from 40 through 50"
    );
  }
  if (!Number.isInteger(value.minimumPassesPerSource)
    || value.minimumPassesPerSource < 3
    || value.minimumPassesPerSource > 5) {
    issue(
      issues,
      `${path}.minimumPassesPerSource`,
      "must be an integer from 3 through 5"
    );
  }
  if (!Number.isFinite(value.minimumPassRatePerSurface)
    || value.minimumPassRatePerSurface < 0.75
    || value.minimumPassRatePerSurface > 1) {
    issue(
      issues,
      `${path}.minimumPassRatePerSurface`,
      "must be from 0.75 through 1"
    );
  }
  if (value.maximumIntegrityViolations !== 0) {
    issue(
      issues,
      `${path}.maximumIntegrityViolations`,
      "must be zero"
    );
  }
}

function validateSelectorDependencyClosure(value, selectorSha256, issues) {
  const path = "precommitmentArtifact.selectorDependencyClosure";
  exact(value, SELECTOR_DEPENDENCY_CLOSURE_FIELDS, path, issues);
  if (!isRecord(value)) return;
  if (value.protocol !== SELECTOR_DEPENDENCY_BUNDLE_PROTOCOL) {
    issue(issues, `${path}.protocol`, "unsupported protocol");
  }
  if (!Array.isArray(value.files)
    || value.files.length !== SELECTOR_DEPENDENCY_PATHS.length) {
    issue(
      issues,
      `${path}.files`,
      "must contain the exact selector and validator dependency closure"
    );
  } else {
    value.files.forEach((entry, index) => {
      const entryPath = `${path}.files[${index}]`;
      exact(entry, SELECTOR_DEPENDENCY_FILE_FIELDS, entryPath, issues);
      if (!isRecord(entry)) return;
      if (entry.path !== SELECTOR_DEPENDENCY_PATHS[index]) {
        issue(
          issues,
          `${entryPath}.path`,
          `must be exactly ${SELECTOR_DEPENDENCY_PATHS[index]}`
        );
      }
      sha(entry.sha256, `${entryPath}.sha256`, issues);
      const dependencyBytes = strictBase64(
        entry.bytesBase64,
        `${entryPath}.bytesBase64`,
        issues
      );
      if (dependencyBytes.byteLength > 0
        && sha256Hex(dependencyBytes) !== entry.sha256) {
        issue(
          issues,
          `${entryPath}.sha256`,
          "must bind the embedded dependency bytes"
        );
      }
    });
  }
  if (SHA256.test(selectorSha256 ?? "")
    && sha256Hex(canonicalBytes(value)) !== selectorSha256) {
    issue(
      issues,
      "precommitmentArtifact.selectorSha256",
      "must bind the exact canonical selector dependency closure"
    );
  }
}

function validatePublicationReceipt(receipt, keys, issues) {
  exact(receipt, RECEIPT_FIELDS, "precommitPublicationReceipt", issues);
  if (receipt?.protocol !== PRECOMMIT_RECEIPT_PROTOCOL) {
    issue(
      issues,
      "precommitPublicationReceipt.protocol",
      "unsupported protocol"
    );
  }
  exact(
    receipt?.statement,
    PUBLICATION_STATEMENT_FIELDS,
    "precommitPublicationReceipt.statement",
    issues
  );
  const statement = receipt?.statement;
  normalized(
    statement?.campaignId,
    "precommitPublicationReceipt.statement.campaignId",
    issues
  );
  for (const field of [
    "precommitmentSha256",
    "precommitmentArtifactSha256",
    "registryKeyFingerprintSha256",
    "registryRootIdentitySha256"
  ]) {
    sha(
      statement?.[field],
      `precommitPublicationReceipt.statement.${field}`,
      issues
    );
  }
  isoDate(
    statement?.publishedAt,
    "precommitPublicationReceipt.statement.publishedAt",
    issues
  );
  normalized(
    statement?.publisher,
    "precommitPublicationReceipt.statement.publisher",
    issues
  );
  verifyReceiptSignature(
    receipt,
    "precommitPublicationReceipt",
    keys?.publicKey,
    issues
  );
}

function validateIssueBindings(
  input,
  precommit,
  publication,
  registry,
  issues
) {
  const campaignId = precommit?.releaseInput?.campaignId;
  const precommitmentSha256 = precommit?.precommitmentSha256;
  if (precommit?.registryPublicKeyFingerprintSha256
    !== registry.keys.fingerprint) {
    issue(
      issues,
      "precommitmentArtifact.registryPublicKeyFingerprintSha256",
      "must match the externally trusted registry key fingerprint"
    );
  }
  if (precommit?.registryRootIdentitySha256
    !== registry.rootIdentity.identitySha256) {
    issue(
      issues,
      "precommitmentArtifact.registryRootIdentitySha256",
      "must match the initialized registry-root identity"
    );
  }
  if (publication?.statement?.campaignId !== campaignId) {
    issue(
      issues,
      "precommitPublicationReceipt.statement.campaignId",
      "precommitment and publication receipt must share a campaign"
    );
  }
  if (publication?.statement?.precommitmentSha256 !== precommitmentSha256) {
    issue(
      issues,
      "precommitPublicationReceipt.statement.precommitmentSha256",
      "must match the published precommitment"
    );
  }
  if (publication?.statement?.precommitmentArtifactSha256
    !== sha256Hex(input.precommitmentArtifactBytes)) {
    issue(
      issues,
      "precommitPublicationReceipt.statement.precommitmentArtifactSha256",
      "must bind the exact precommitment artifact"
    );
  }
  if (publication?.statement?.registryKeyFingerprintSha256
    !== registry.keys.fingerprint) {
    issue(
      issues,
      "precommitPublicationReceipt.statement.registryKeyFingerprintSha256",
      "must match the externally trusted registry key fingerprint"
    );
  }
  if (publication?.statement?.registryRootIdentitySha256
    !== registry.rootIdentity.identitySha256) {
    issue(
      issues,
      "precommitPublicationReceipt.statement.registryRootIdentitySha256",
      "must match the initialized registry-root identity"
    );
  }
}

function validateStoredPublication(
  storedBytes,
  input,
  precommit,
  publication,
  registry
) {
  const issues = [];
  const stored = decodeCanonical(
    storedBytes,
    "registryPublicationState",
    issues
  );
  exact(
    stored,
    PUBLICATION_STATE_FIELDS,
    "registryPublicationState",
    issues
  );
  if (stored?.protocol !== PUBLICATION_STATE_PROTOCOL) {
    issue(
      issues,
      "registryPublicationState.protocol",
      "unsupported protocol"
    );
  }
  normalized(
    stored?.campaignId,
    "registryPublicationState.campaignId",
    issues
  );
  for (const field of [
    "precommitmentSha256",
    "precommitmentArtifactSha256",
    "precommitPublicationReceiptSha256",
    "registryKeyFingerprintSha256",
    "registryRootIdentitySha256"
  ]) {
    sha(
      stored?.[field],
      `registryPublicationState.${field}`,
      issues
    );
  }
  const storedReceipt = strictBase64(
    stored?.precommitPublicationReceiptBase64,
    "registryPublicationState.precommitPublicationReceiptBase64",
    issues
  );
  const expectedCampaignId = precommit?.releaseInput?.campaignId;
  const expectedPrecommitmentSha256 = precommit?.precommitmentSha256;
  const expectedArtifactSha256 = isBytes(input.precommitmentArtifactBytes)
    ? sha256Hex(input.precommitmentArtifactBytes)
    : "";
  const expectedReceiptSha256 = isBytes(
    input.precommitPublicationReceiptBytes
  )
    ? sha256Hex(input.precommitPublicationReceiptBytes)
    : "";
  if (stored?.campaignId !== expectedCampaignId
    || publication?.statement?.campaignId !== expectedCampaignId) {
    issue(
      issues,
      "registryPublicationState.campaignId",
      "does not match the requested campaign"
    );
  }
  if (stored?.precommitmentSha256 !== expectedPrecommitmentSha256
    || publication?.statement?.precommitmentSha256
      !== expectedPrecommitmentSha256) {
    issue(
      issues,
      "registryPublicationState.precommitmentSha256",
      "does not match the campaign's published precommitment"
    );
  }
  if (stored?.precommitmentArtifactSha256 !== expectedArtifactSha256
    || publication?.statement?.precommitmentArtifactSha256
      !== expectedArtifactSha256) {
    issue(
      issues,
      "registryPublicationState.precommitmentArtifactSha256",
      "does not bind the exact precommitment artifact"
    );
  }
  if (stored?.precommitPublicationReceiptSha256 !== expectedReceiptSha256
    || !storedReceipt.equals(input.precommitPublicationReceiptBytes)) {
    issue(
      issues,
      "precommitPublicationReceipt",
      "does not match the registry's published receipt"
    );
  }
  if (stored?.registryKeyFingerprintSha256 !== registry.keys.fingerprint
    || publication?.statement?.registryKeyFingerprintSha256
      !== registry.keys.fingerprint) {
    issue(
      issues,
      "registryPublicationState.registryKeyFingerprintSha256",
      "does not match the initialized registry identity"
    );
  }
  if (stored?.registryRootIdentitySha256
      !== registry.rootIdentity.identitySha256
    || publication?.statement?.registryRootIdentitySha256
      !== registry.rootIdentity.identitySha256) {
    issue(
      issues,
      "registryPublicationState.registryRootIdentitySha256",
      "does not match the initialized registry-root identity"
    );
  }
  fail(issues);
}

async function initializeRegistryRoot(registryDirectory, keys) {
  const observed = await inspectRegistryRoot(registryDirectory);
  const identityPath = join(registryDirectory, ROOT_IDENTITY_FILE);
  const anchorPath = registryRootAnchorPath(observed, keys);
  const existingAnchor = await readOptionalFileNoFollow(
    anchorPath,
    "registryRootAnchor"
  );
  if (existingAnchor !== undefined) {
    const identity = validateRootIdentity(
      existingAnchor,
      observed,
      keys
    );
    const identityBytes = await readFileNoFollow(
      identityPath,
      "registryRootIdentity"
    );
    if (!identityBytes.equals(existingAnchor)) {
      throw rootError(
        "the registry-root identity does not match its durable anchor"
      );
    }
    return Object.freeze({
      ...observed,
      anchorPath,
      identitySha256: sha256Hex(identityBytes),
      rootNonceHex: identity.statement.rootNonceHex
    });
  }

  let identityBytes;
  let identityHandle;
  try {
    identityHandle = await open(
      identityPath,
      fsConstants.O_CREAT
        | fsConstants.O_EXCL
        | fsConstants.O_WRONLY
        | (fsConstants.O_NOFOLLOW ?? 0),
      0o600
    );
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw rootError(
        "could not atomically initialize the registry-root identity"
      );
    }
  }

  if (identityHandle !== undefined) {
    try {
      const entries = await readdir(registryDirectory);
      if (entries.length !== 1 || entries[0] !== ROOT_IDENTITY_FILE) {
        throw rootError(
          "an uninitialized registry root must contain no prior state"
        );
      }
      identityBytes = signedReceiptBytes(
        ROOT_IDENTITY_PROTOCOL,
        {
          registryKeyFingerprintSha256: keys.fingerprint,
          rootDevice: observed.rootDevice,
          rootInode: observed.rootInode,
          rootNonceHex: generateEntropyBytes().toString("hex"),
          rootRealPath: observed.rootRealPath
        },
        keys
      );
      await identityHandle.writeFile(identityBytes);
      await identityHandle.sync();
    } catch (error) {
      if (error instanceof Final50RegistryError) throw error;
      throw rootError(
        "could not durably initialize the registry-root identity"
      );
    } finally {
      await identityHandle.close();
    }
    await syncDirectory(registryDirectory, "registryRootIdentity");
  } else {
    identityBytes = await readFileNoFollow(
      identityPath,
      "registryRootIdentity"
    );
  }

  const current = await inspectRegistryRoot(registryDirectory);
  const identity = validateRootIdentity(identityBytes, current, keys);
  await persistExactAnchor(anchorPath, identityBytes);
  return Object.freeze({
    ...current,
    anchorPath,
    identitySha256: sha256Hex(identityBytes),
    rootNonceHex: identity.statement.rootNonceHex
  });
}

async function assertRegistryRoot(registry) {
  const observed = await inspectRegistryRoot(registry.registryDirectory);
  assertPinnedRootObservation(observed, registry.rootIdentity);
  const anchorBytes = await readFileNoFollow(
    registry.rootIdentity.anchorPath,
    "registryRootAnchor"
  );
  const identityBytes = await readFileNoFollow(
    join(registry.registryDirectory, ROOT_IDENTITY_FILE),
    "registryRootIdentity"
  );
  if (!identityBytes.equals(anchorBytes)
    || sha256Hex(identityBytes)
      !== registry.rootIdentity.identitySha256) {
    throw rootError(
      "the persisted registry-root identity or anchor was replaced"
    );
  }
  const anchoredIdentity = validateRootIdentity(
    anchorBytes,
    observed,
    registry.keys
  );
  validateRootIdentity(
    identityBytes,
    observed,
    registry.keys
  );
  if (anchoredIdentity.statement.rootNonceHex
    !== registry.rootIdentity.rootNonceHex) {
    throw rootError(
      "the persisted registry-root identity nonce changed"
    );
  }
  const after = await inspectRegistryRoot(registry.registryDirectory);
  assertPinnedRootObservation(after, registry.rootIdentity);
}

function registryRootAnchorPath(observed, keys) {
  const key = sha256Hex(canonicalBytes({
    protocol: ROOT_ANCHOR_KEY_PROTOCOL,
    registryKeyFingerprintSha256: keys.fingerprint,
    rootRealPath: observed.rootRealPath
  }));
  return join(
    dirname(observed.rootRealPath),
    `.omega-final50-registry-anchor-${key}.json`
  );
}

async function persistExactAnchor(path, identityBytes) {
  let handle;
  try {
    handle = await open(
      path,
      fsConstants.O_CREAT
        | fsConstants.O_EXCL
        | fsConstants.O_WRONLY
        | (fsConstants.O_NOFOLLOW ?? 0),
      0o600
    );
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw rootError(
        "could not atomically persist the registry-root anchor"
      );
    }
  }
  if (handle !== undefined) {
    try {
      await handle.writeFile(identityBytes);
      await handle.sync();
    } catch {
      throw rootError(
        "could not durably persist the registry-root anchor"
      );
    } finally {
      await handle.close();
    }
    await syncDirectory(dirname(path), "registryRootAnchor");
    return;
  }
  const existing = await readFileNoFollow(path, "registryRootAnchor");
  if (!existing.equals(identityBytes)) {
    throw rootError(
      "an existing registry-root anchor identifies another inode"
    );
  }
}

async function inspectRegistryRoot(registryDirectory) {
  try {
    const before = await lstat(registryDirectory, { bigint: true });
    if (before.isSymbolicLink()) {
      throw rootError("symbolic-link registry roots are forbidden");
    }
    if (!before.isDirectory()) {
      throw rootError("the registry root must be a directory");
    }
    const rootRealPath = await realpath(registryDirectory);
    const after = await lstat(registryDirectory, { bigint: true });
    if (after.isSymbolicLink() || !after.isDirectory()
      || before.dev !== after.dev || before.ino !== after.ino) {
      throw rootError(
        "the registry root changed while its identity was inspected"
      );
    }
    return Object.freeze({
      rootDevice: after.dev.toString(10),
      rootInode: after.ino.toString(10),
      rootRealPath
    });
  } catch (error) {
    if (error instanceof Final50RegistryError) throw error;
    throw rootError(
      "the initialized registry root is missing, replaced, or unreadable"
    );
  }
}

function validateRootIdentity(identityBytes, observed, keys) {
  const issues = [];
  const identity = decodeCanonical(
    identityBytes,
    "registryRootIdentity",
    issues
  );
  exact(identity, RECEIPT_FIELDS, "registryRootIdentity", issues);
  if (identity?.protocol !== ROOT_IDENTITY_PROTOCOL) {
    issue(issues, "registryRootIdentity.protocol", "unsupported protocol");
  }
  exact(
    identity?.statement,
    ROOT_IDENTITY_STATEMENT_FIELDS,
    "registryRootIdentity.statement",
    issues
  );
  const statement = identity?.statement;
  sha(
    statement?.registryKeyFingerprintSha256,
    "registryRootIdentity.statement.registryKeyFingerprintSha256",
    issues
  );
  sha(
    statement?.rootNonceHex,
    "registryRootIdentity.statement.rootNonceHex",
    issues
  );
  if (/^0{64}$/.test(statement?.rootNonceHex ?? "")) {
    issue(
      issues,
      "registryRootIdentity.statement.rootNonceHex",
      "must not be all zeroes"
    );
  }
  for (const field of ["rootDevice", "rootInode"]) {
    if (!UNSIGNED_DECIMAL.test(statement?.[field] ?? "")) {
      issue(
        issues,
        `registryRootIdentity.statement.${field}`,
        "must be a canonical unsigned decimal"
      );
    }
  }
  if (typeof statement?.rootRealPath !== "string"
    || statement.rootRealPath.length === 0
    || statement.rootRealPath.includes("\0")) {
    issue(
      issues,
      "registryRootIdentity.statement.rootRealPath",
      "must be a non-empty canonical real path"
    );
  }
  verifyReceiptSignature(
    identity,
    "registryRootIdentity",
    keys.publicKey,
    issues
  );
  if (statement?.registryKeyFingerprintSha256 !== keys.fingerprint) {
    issue(
      issues,
      "registryRootIdentity.statement.registryKeyFingerprintSha256",
      "must match the initialized registry signing key"
    );
  }
  for (const field of ["rootDevice", "rootInode", "rootRealPath"]) {
    if (statement?.[field] !== observed[field]) {
      issue(
        issues,
        `registryRootIdentity.statement.${field}`,
        "does not match the current registry-root identity"
      );
    }
  }
  fail(issues);
  return identity;
}

function assertPinnedRootObservation(observed, pinned) {
  for (const field of ["rootDevice", "rootInode", "rootRealPath"]) {
    if (observed[field] !== pinned[field]) {
      throw rootError(
        "the initialized registry root path now resolves to a replaced inode"
      );
    }
  }
}

function rootError(message) {
  return new Final50RegistryError([{
    path: "registryDirectory",
    message
  }]);
}

function loadSigningKeys(input, issues) {
  bytesRequired(
    input.registryPrivateKeyPkcs8Bytes,
    "registryPrivateKeyPkcs8Bytes",
    issues
  );
  bytesRequired(
    input.registryPublicKeySpkiBytes,
    "registryPublicKeySpkiBytes",
    issues
  );
  sha(
    input.trustedRegistryPublicKeyFingerprintSha256,
    "trustedRegistryPublicKeyFingerprintSha256",
    issues
  );
  if (!isBytes(input.registryPrivateKeyPkcs8Bytes)
    || !isBytes(input.registryPublicKeySpkiBytes)) {
    return undefined;
  }
  let privateKey;
  let publicKey;
  try {
    privateKey = createPrivateKey({
      key: Buffer.from(input.registryPrivateKeyPkcs8Bytes),
      format: "der",
      type: "pkcs8"
    });
    publicKey = createPublicKey({
      key: Buffer.from(input.registryPublicKeySpkiBytes),
      format: "der",
      type: "spki"
    });
    if (privateKey.asymmetricKeyType !== "ed25519"
      || publicKey.asymmetricKeyType !== "ed25519") {
      throw new Error("not Ed25519");
    }
    if (!Buffer.from(privateKey.export({
      format: "der",
      type: "pkcs8"
    })).equals(Buffer.from(input.registryPrivateKeyPkcs8Bytes))
      || !Buffer.from(publicKey.export({
        format: "der",
        type: "spki"
      })).equals(Buffer.from(input.registryPublicKeySpkiBytes))) {
      throw new Error("non-canonical DER");
    }
    if (!Buffer.from(createPublicKey(privateKey).export({
      format: "der",
      type: "spki"
    })).equals(Buffer.from(input.registryPublicKeySpkiBytes))) {
      throw new Error("private and public keys do not correspond");
    }
  } catch {
    issue(
      issues,
      "registryPrivateKeyPkcs8Bytes",
      "canonical DER Ed25519 PKCS8/SPKI signing keys are required"
    );
    return undefined;
  }
  const fingerprint = sha256Hex(input.registryPublicKeySpkiBytes);
  if (fingerprint
    !== input.trustedRegistryPublicKeyFingerprintSha256) {
    issue(
      issues,
      "registryPublicKeySpkiBytes",
      "must match the externally trusted registry key fingerprint"
    );
  }
  return { privateKey, publicKey, fingerprint };
}

function generateEntropyBytes() {
  let entropy;
  do {
    entropy = randomBytes(32);
  } while (entropy.every((value) => value === 0));
  return entropy;
}

function signedReceiptBytes(protocol, statement, keys) {
  const signingBytes = canonicalBytes({ protocol, statement });
  const signature = signMessage(null, signingBytes, keys.privateKey);
  if (signature.byteLength !== 64
    || !verifySignature(
      null,
      signingBytes,
      keys.publicKey,
      signature
    )) {
    throw new Final50RegistryError([{
      path: "registryPrivateKeyPkcs8Bytes",
      message: "does not correspond to the trusted public key"
    }]);
  }
  return canonicalBytes({
    protocol,
    statement,
    signature: signature.toString("base64")
  });
}

function verifyReceiptSignature(receipt, path, publicKey, issues) {
  const signature = strictBase64(
    receipt?.signature,
    `${path}.signature`,
    issues
  );
  if (signature.byteLength !== 64) {
    issue(issues, `${path}.signature`, "must be a 64-byte Ed25519 signature");
    return;
  }
  if (publicKey === undefined || !isRecord(receipt?.statement)) return;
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

async function writeExclusive(
  path,
  bytes,
  field,
  existsMessage,
  beforeWrite
) {
  const handle = await openExclusive(path, field, existsMessage);
  try {
    await beforeWrite?.();
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    if (error instanceof Final50RegistryError) throw error;
    throw new Final50RegistryError([{
      path: field,
      message: "could not atomically persist append-only registry state"
    }]);
  } finally {
    await handle?.close();
  }
  await syncDirectory(dirname(path), field);
}

async function openExclusive(path, field, existsMessage) {
  try {
    return await open(
      path,
      fsConstants.O_CREAT
        | fsConstants.O_EXCL
        | fsConstants.O_WRONLY
        | (fsConstants.O_NOFOLLOW ?? 0),
      0o600
    );
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Final50RegistryError([{
        path: field,
        message: existsMessage
      }]);
    }
    throw new Final50RegistryError([{
      path: field,
      message: "could not atomically claim append-only registry state"
    }]);
  }
}

async function readOptionalFileNoFollow(path, field) {
  try {
    await lstat(path, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Final50RegistryError([{
      path: field,
      message: "is replaced or unreadable"
    }]);
  }
  return readFileNoFollow(path, field);
}

async function readFileNoFollow(path, field) {
  let handle;
  try {
    const before = await lstat(path, { bigint: true });
    if (before.isSymbolicLink() || !before.isFile()) {
      throw new Final50RegistryError([{
        path: field,
        message: "must be an existing non-symlink registry state file"
      }]);
    }
    handle = await open(
      path,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)
    );
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()
      || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Final50RegistryError([{
        path: field,
        message: "registry state changed while it was opened"
      }]);
    }
    if (opened.size > BigInt(MAX_REGISTRY_ARTIFACT_BYTES)) {
      throw new Final50RegistryError([{
        path: field,
        message: "registry state exceeds the configured artifact size limit"
      }]);
    }
    const bytes = await handle.readFile();
    const after = await lstat(path, { bigint: true });
    if (after.isSymbolicLink() || !after.isFile()
      || after.dev !== opened.dev || after.ino !== opened.ino) {
      throw new Final50RegistryError([{
        path: field,
        message: "registry state changed while it was read"
      }]);
    }
    return bytes;
  } catch (error) {
    if (error instanceof Final50RegistryError) throw error;
    throw new Final50RegistryError([{
      path: field,
      message: "is missing, replaced, or unreadable"
    }]);
  } finally {
    await handle?.close();
  }
}

async function syncDirectory(path, field) {
  let handle;
  try {
    handle = await open(
      path,
      fsConstants.O_RDONLY
        | (fsConstants.O_DIRECTORY ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0)
    );
    await handle.sync();
  } catch {
    throw new Final50RegistryError([{
      path: field,
      message: "registry state was written but its directory was not durable"
    }]);
  } finally {
    await handle?.close();
  }
}

function campaignStatePath(directory, kind, campaignId) {
  const key = sha256Hex(canonicalBytes({ campaignId }));
  return join(resolve(directory), `${kind}-${key}.json`);
}

function campaignClaimPath(registry, kind, campaignId) {
  const key = sha256Hex(canonicalBytes({
    protocol: CAMPAIGN_CLAIM_KEY_PROTOCOL,
    registryRootIdentitySha256: registry.rootIdentity.identitySha256,
    kind,
    campaignId
  }));
  return join(
    dirname(registry.rootIdentity.rootRealPath),
    `.omega-final50-campaign-claim-${key}.json`
  );
}

function requireRegistryHandle(registry) {
  const state = registryHandles.get(registry);
  if (state === undefined) {
    throw new Final50RegistryError([{
      path: "registry",
      message: "must be a handle returned by createFinal50Registry"
    }]);
  }
  return state;
}

function validateDirectory(value, issues) {
  if (typeof value !== "string" || value.length === 0
    || value !== value.trim() || value.includes("\0")) {
    issue(
      issues,
      "registryDirectory",
      "must be a non-empty local append-only registry directory"
    );
  }
}

function decodeCanonical(bytes, path, issues) {
  if (!isBytes(bytes)) {
    issue(issues, path, "exact canonical bytes are required");
    return undefined;
  }
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true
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

function strictBase64(value, path, issues) {
  if (typeof value !== "string" || value.length === 0) {
    issue(issues, path, "canonical non-empty base64 is required");
    return Buffer.alloc(0);
  }
  if (value.length > MAX_REGISTRY_ARTIFACT_BYTES * 2) {
    issue(issues, path, "exceeds the registry artifact size limit");
    return Buffer.alloc(0);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.byteLength === 0 || decoded.toString("base64") !== value) {
    issue(issues, path, "canonical non-empty base64 is required");
  }
  return decoded;
}

function bytesRequired(value, path, issues) {
  if (!isBytes(value) || value.byteLength === 0) {
    issue(issues, path, "non-empty exact bytes are required");
  }
}

function normalized(value, path, issues) {
  if (typeof value !== "string" || value.length === 0
    || value.length > MAX_NORMALIZED_LENGTH
    || value !== value.trim() || !NORMALIZED.test(value)) {
    issue(
      issues,
      path,
      `must be a normalized non-empty string of at most ${MAX_NORMALIZED_LENGTH} characters`
    );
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

function snapshotInput(value, path = "input", state) {
  const context = state ?? {
    depth: 0,
    seen: new WeakSet()
  };
  if (context.depth > MAX_SNAPSHOT_DEPTH) {
    throw new Final50RegistryError([{
      path,
      message: `input nesting exceeds ${MAX_SNAPSHOT_DEPTH} levels`
    }]);
  }
  if (isSharedBacked(value)) {
    throw new Final50RegistryError([{
      path,
      message: "SharedArrayBuffer-backed input is forbidden"
    }]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    if (value.byteLength > MAX_REGISTRY_ARTIFACT_BYTES) {
      throw new Final50RegistryError([{
        path,
        message:
          `exact bytes exceed the ${MAX_REGISTRY_ARTIFACT_BYTES}-byte registry limit`
      }]);
    }
    return Buffer.isBuffer(value)
      ? Buffer.from(value)
      : new Uint8Array(value);
  }
  if (Array.isArray(value) || isRecord(value)) {
    if (context.seen.has(value)) {
      throw new Final50RegistryError([{
        path,
        message: "cyclic input is forbidden"
      }]);
    }
    context.seen.add(value);
    const childState = {
      depth: context.depth + 1,
      seen: context.seen
    };
    try {
      if (Array.isArray(value)) {
        return value.map((item, index) =>
          snapshotInput(item, `${path}.${index}`, childState));
      }
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key,
        snapshotInput(item, `${path}.${key}`, childState)
      ]));
    } finally {
      context.seen.delete(value);
    }
  }
  return value;
}

function isSharedBacked(value) {
  if (typeof SharedArrayBuffer === "undefined") return false;
  if (value instanceof SharedArrayBuffer) return true;
  return ArrayBuffer.isView(value)
    && value.buffer instanceof SharedArrayBuffer;
}

function canonicalBytes(value) {
  return Buffer.from(canonicalizeFinal50Json(value), "utf8");
}

function issue(issues, path, message) {
  issues.push({ path, message });
}

function fail(issues) {
  if (issues.length > 0) throw new Final50RegistryError(issues);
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
  return Buffer.isBuffer(value) || value instanceof Uint8Array;
}

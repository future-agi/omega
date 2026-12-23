import { createHash } from "node:crypto";
import {
  OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
  OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE,
  OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION,
  OMEGA_CANONICAL_AGENT_CONTROLLER_TOOL_POLICY,
  OMEGA_CANONICAL_AGENT_CONTROLLER_TURN_POLICY,
  OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION,
  OMEGA_MODEL_RETRY_PROTOCOL,
  type CanonicalResolvedRuntimeManifest,
  type CanonicalAgentControllerReceipt
} from "@omega/core";
import { alphaParityProfile, type HarnessProfile } from "./profiles.js";
import {
  declaredExecutedVerificationIsolationPolicy,
  type HarnessExecutedVerificationIdentity
} from "./runtime-composition.js";

/** Versioned, deterministic description of static composition only. It is never run evidence. */
export const OMEGA_AGENT_COMPOSITION_REFERENCE_PROTOCOL =
  "omega-agent-composition-reference/v1" as const;

/** The only execution topology represented by the shared composition reference. */
export const OMEGA_AGENT_COMPOSITION_EXECUTION_MODE = Object.freeze({
  bridge: "standard",
  relay: "single",
  replay: "none"
} as const);

/**
 * Benchmark-side behavior is allowed only when the same behavior is part of the
 * fingerprinted controller composition. These ids are the protocol's canonical names.
 */
export const OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY = Object.freeze({
  decomposition: "task-decomposition",
  adversarialVerification: "adversarial-verification",
  proofSearch: "proof-search"
} as const);

const FORBIDDEN_RUNTIME_MANIFEST_KEYS = /^(?:api[_-]?key|access[_-]?token|auth(?:orization)?|credential|secret|password|cookie|headers?|env(?:ironment)?)$/i;

export type OmegaAgentCompositionJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly OmegaAgentCompositionJsonValue[]
  | { readonly [key: string]: OmegaAgentCompositionJsonValue };

/** A lowercase SHA-256 digest. Runtime validation enforces the 64-hex shape. */
export type OmegaAgentCompositionHash = string;

export type OmegaAgentCompositionErrorCode =
  | "alternate_bridge"
  | "benchmark_capability_not_shared"
  | "fingerprint_emission_failed"
  | "fingerprint_mismatch"
  | "invalid_canonical_json"
  | "invalid_hash"
  | "invalid_reference"
  | "missing_identity_field"
  | "multi_model_relay"
  | "replay_not_allowed"
  | "unknown_identity_field"
  | "unknown_identity_value"
  | "unsupported_protocol";

export class OmegaAgentCompositionError extends Error {
  readonly code: OmegaAgentCompositionErrorCode;
  readonly path: string | undefined;

  constructor(code: OmegaAgentCompositionErrorCode, message: string, path?: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "OmegaAgentCompositionError";
    this.code = code;
    this.path = path;
  }
}

export interface OmegaAgentCompositionExecutionModeDeclaration {
  readonly bridge: string;
  readonly relay: string;
  readonly replay: string;
}

export interface OmegaAgentCompositionExecutionMode {
  readonly bridge: "standard";
  readonly relay: "single";
  readonly replay: "none";
}

export interface OmegaAgentCompositionBenchmarkSideDeclaration {
  readonly decomposition: boolean;
  readonly adversarialVerification: boolean;
  readonly proofSearch: boolean;
}

export interface OmegaAgentCompositionModeInput {
  readonly executionMode: OmegaAgentCompositionExecutionModeDeclaration;
  readonly controllerCapabilities: readonly string[];
  readonly benchmarkSide: OmegaAgentCompositionBenchmarkSideDeclaration;
}

export interface OmegaAgentCompositionToolIdentity {
  readonly name: string;
  /** Optional hash of the tool's public contract/schema, never invocation arguments. */
  readonly contractHash?: OmegaAgentCompositionHash;
}

export type OmegaAgentCompositionToolIdentityInput = string | OmegaAgentCompositionToolIdentity;

export interface OmegaAgentCompositionReferenceInput {
  readonly controller: {
    readonly protocol: string;
    readonly buildId: string;
    /** Set-like; sorted and deduplicated before entering the composition fingerprint. */
    readonly capabilities: readonly string[];
  };
  readonly turnSemantics: {
    readonly schema: string;
    /** Hashed into the reference; the raw config is never emitted. */
    readonly config: OmegaAgentCompositionJsonValue;
  };
  readonly delegation: {
    readonly mechanismId: string;
    /** Hashed into the reference; the raw config is never emitted. */
    readonly config: OmegaAgentCompositionJsonValue;
  };
  readonly organProfile: {
    readonly profileId: string;
    /** Set-like identity records; sorted and deduplicated before hashing. */
    readonly resolvedOrgans: readonly OmegaAgentCompositionJsonValue[];
  };
  readonly policy: {
    readonly schema: string;
    /** Hashed into the reference; the raw policy document is never emitted. */
    readonly document: OmegaAgentCompositionJsonValue;
  };
  readonly evidenceIdentityScheme: string;
  readonly executionMode: OmegaAgentCompositionExecutionModeDeclaration;
  /** Required explicit declarations; omission is not treated as `false`. */
  readonly benchmarkSide: OmegaAgentCompositionBenchmarkSideDeclaration;
  readonly surface: {
    readonly surfaceName: string;
    /** The caller supplies only a SHA-256 digest. Raw prompts are not accepted. */
    readonly promptHash: OmegaAgentCompositionHash;
    /** Set-like public tool identities. Tool arguments are not accepted. */
    readonly toolInventory: readonly OmegaAgentCompositionToolIdentityInput[];
    readonly sandboxId: string;
    readonly approvalMode: string;
    readonly durabilityBackend: string;
    readonly rsiEnabled: boolean;
  };
}

/**
 * Inputs not already carried by core's canonical controller receipt. The reference helper
 * fixes standard/single/no-replay execution and declares no benchmark-side extras.
 */
export interface OmegaAgentCompositionFromCanonicalControllerReceiptInput {
  readonly controllerReceipt: CanonicalAgentControllerReceipt;
  readonly controllerCapabilities: readonly string[];
  readonly resolvedOrgans: readonly OmegaAgentCompositionJsonValue[];
  readonly delegation: OmegaAgentCompositionReferenceInput["delegation"];
  readonly policy: OmegaAgentCompositionReferenceInput["policy"];
  readonly evidenceIdentityScheme: string;
  readonly surface: OmegaAgentCompositionReferenceInput["surface"];
}

/**
 * Public construction facts for a harness-composed runtime. The caller supplies
 * only selected policy classes and the concrete component wiring; hooks and stores
 * themselves never enter this shape.
 */
export interface HarnessResolvedRuntimeManifestInput {
  readonly profile: HarnessProfile;
  readonly runtimeOrgans: object;
  /**
   * Shared composition callers supply this explicitly. Direct legacy callers default to a
   * fail-closed unavailable identity for alpha so omission cannot look like execution evidence.
   */
  readonly executedVerificationIdentity?: HarnessExecutedVerificationIdentity;
  readonly approvalMode: string;
  readonly riskThreshold: string;
  readonly memoryMode: string;
  readonly durability: string;
  readonly sandboxKind: string;
  readonly policyMode: string;
  readonly budgetMode: string;
}

/** Build the structured canonical manifest from the profile and its actual runtime wiring. */
export function createHarnessResolvedRuntimeManifest(
  input: HarnessResolvedRuntimeManifestInput
): CanonicalResolvedRuntimeManifest {
  const executedVerification = input.executedVerificationIdentity ??
    defaultManifestExecutedVerificationIdentity(input.profile);
  return {
    organs: Object.entries(input.runtimeOrgans)
      // `sideCalls` is the side-call ledger and `compactTurnHints` a runtime flag: wiring beside the organs, not organs.
      .filter(([id, value]) => value !== undefined && id !== "sideCalls" && id !== "compactTurnHints")
      .map(([id]) => ({
        id,
        config: harnessOrganConfig(input.profile, id, executedVerification)
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    approval: { mode: input.approvalMode, riskThreshold: input.riskThreshold },
    memory: { mode: input.memoryMode, durability: input.durability },
    sandbox: { kind: input.sandboxKind },
    policy: { mode: input.policyMode, budgetMode: input.budgetMode }
  };
}

export interface OmegaAgentCompositionIdentity {
  readonly controller: {
    readonly protocol: string;
    readonly buildId: string;
    readonly capabilities: readonly string[];
  };
  readonly turnSemantics: {
    readonly schema: string;
    readonly configHash: OmegaAgentCompositionHash;
  };
  readonly delegation: {
    readonly mechanismId: string;
    readonly configHash: OmegaAgentCompositionHash;
  };
  readonly organProfile: {
    readonly profileId: string;
    readonly resolvedOrgansHash: OmegaAgentCompositionHash;
  };
  readonly policy: {
    readonly schema: string;
    readonly documentHash: OmegaAgentCompositionHash;
  };
  readonly evidenceIdentityScheme: string;
  readonly executionMode: OmegaAgentCompositionExecutionMode;
}

export interface OmegaAgentSurfaceReference {
  readonly surfaceName: string;
  readonly promptHash: OmegaAgentCompositionHash;
  readonly toolInventoryHash: OmegaAgentCompositionHash;
  readonly sandboxId: string;
  readonly approvalMode: string;
  readonly durabilityBackend: string;
  readonly rsiEnabled: boolean;
}

export interface OmegaAgentCompositionReference {
  readonly protocol: typeof OMEGA_AGENT_COMPOSITION_REFERENCE_PROTOCOL;
  /** SHA-256 of the protocol plus `composition`; surface declarations are excluded. */
  readonly compositionFingerprint: OmegaAgentCompositionHash;
  readonly composition: OmegaAgentCompositionIdentity;
  /** Static deployment declarations. These do not attest to an attempted or completed run. */
  readonly surface: OmegaAgentSurfaceReference;
}

export type OmegaAgentSurfaceReferenceField = keyof OmegaAgentSurfaceReference;

export interface OmegaAgentSurfaceReferenceDifference {
  readonly field: OmegaAgentSurfaceReferenceField;
  readonly left: string | boolean;
  readonly right: string | boolean;
}

export interface OmegaAgentCompositionComparison {
  readonly classification: "same-composition" | "different-composition";
  readonly sameComposition: boolean;
  readonly compositionFingerprintMatch: boolean;
  readonly compositionDifferences: readonly string[];
  readonly surfaceDifferences: readonly OmegaAgentSurfaceReferenceDifference[];
  readonly explanation: string;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UNKNOWN_IDENTITY_PATTERN = /^(?:unknown|unset|unspecified|n\/a|tbd)$/i;

const REFERENCE_KEYS = ["protocol", "compositionFingerprint", "composition", "surface"] as const;
const COMPOSITION_IDENTITY_KEYS = [
  "controller",
  "turnSemantics",
  "delegation",
  "organProfile",
  "policy",
  "evidenceIdentityScheme",
  "executionMode"
] as const;
const SURFACE_KEYS = [
  "surfaceName",
  "promptHash",
  "toolInventoryHash",
  "sandboxId",
  "approvalMode",
  "durabilityBackend",
  "rsiEnabled"
] as const;

/**
 * Canonical JSON for composition hashing. Object keys are recursively sorted; arrays
 * remain ordered. Values JSON would silently omit or coerce are rejected instead.
 */
export function canonicalizeOmegaAgentCompositionJson(value: unknown): string {
  const normalized = normalizeCanonicalJson(value, "$", new WeakSet<object>());
  return JSON.stringify(normalized);
}

/** SHA-256 over UTF-8 canonical JSON bytes. */
export function hashOmegaAgentCompositionJson(value: unknown): OmegaAgentCompositionHash {
  const canonical = canonicalizeOmegaAgentCompositionJson(value);
  try {
    const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
    if (!SHA256_PATTERN.test(digest)) {
      throw new OmegaAgentCompositionError(
        "fingerprint_emission_failed",
        "Composition SHA-256 emission did not produce a lowercase 64-hex digest."
      );
    }
    return digest;
  } catch (error) {
    if (error instanceof OmegaAgentCompositionError) throw error;
    throw new OmegaAgentCompositionError(
      "fingerprint_emission_failed",
      "Composition SHA-256 emission failed.",
      undefined,
      error
    );
  }
}

/** Sort and deduplicate a set-like collection by each item's canonical JSON bytes. */
export function normalizeOmegaAgentCompositionSet(
  values: readonly OmegaAgentCompositionJsonValue[]
): readonly OmegaAgentCompositionJsonValue[] {
  if (!Array.isArray(values)) {
    throw new OmegaAgentCompositionError(
      "invalid_canonical_json",
      "Composition set input must be an array.",
      "$"
    );
  }
  const canonicalValues = new Set<string>();
  for (let index = 0; index < values.length; index += 1) {
    canonicalValues.add(canonicalizeOmegaAgentCompositionJson(values[index]));
  }
  return [...canonicalValues]
    .sort(compareStrings)
    .map((canonical) => JSON.parse(canonical) as OmegaAgentCompositionJsonValue);
}

/** SHA-256 identity for a set-like collection after canonical sort/deduplication. */
export function hashOmegaAgentCompositionSet(
  values: readonly OmegaAgentCompositionJsonValue[]
): OmegaAgentCompositionHash {
  return hashOmegaAgentCompositionJson(normalizeOmegaAgentCompositionSet(values));
}

/** Hash a set-like inventory of names/public contract hashes, never tool arguments. */
export function hashOmegaAgentCompositionToolInventory(
  tools: readonly OmegaAgentCompositionToolIdentityInput[]
): OmegaAgentCompositionHash {
  if (!Array.isArray(tools)) {
    throw new OmegaAgentCompositionError(
      "missing_identity_field",
      "Parity tool inventory must be an explicit array.",
      "surface.toolInventory"
    );
  }
  const identities: OmegaAgentCompositionJsonValue[] = tools.map((tool, index) => {
    const path = `surface.toolInventory[${index}]`;
    if (typeof tool === "string") {
      return { name: requireIdentityString(tool, path) };
    }
    const record = requireRecord(tool, path);
    assertExactKeys(record, ["name"], ["contractHash"], path);
    const name = requireIdentityString(record.name, `${path}.name`);
    if (record.contractHash === undefined) return { name };
    return {
      name,
      contractHash: requireHash(record.contractHash, `${path}.contractHash`)
    };
  });
  return hashOmegaAgentCompositionSet(identities);
}

/** Fail-closed validation for declarations made while parity mode is enabled. */
export function assertOmegaAgentCompositionMode(input: OmegaAgentCompositionModeInput): void {
  const record = requireRecord(input, "parityMode");
  assertExactKeys(
    record,
    ["executionMode", "controllerCapabilities", "benchmarkSide"],
    [],
    "parityMode"
  );
  const capabilities = normalizeIdentityStringSet(
    record.controllerCapabilities,
    "parityMode.controllerCapabilities"
  );
  validateExecutionMode(record.executionMode, "parityMode.executionMode");
  const benchmarkSide = validateBenchmarkSide(record.benchmarkSide, "parityMode.benchmarkSide");

  const requirements = [
    {
      enabled: benchmarkSide.decomposition,
      capability: OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY.decomposition,
      label: "decomposition"
    },
    {
      enabled: benchmarkSide.adversarialVerification,
      capability: OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY.adversarialVerification,
      label: "adversarial verification"
    },
    {
      enabled: benchmarkSide.proofSearch,
      capability: OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY.proofSearch,
      label: "proof search"
    }
  ] as const;

  for (const requirement of requirements) {
    if (requirement.enabled && !capabilities.includes(requirement.capability)) {
      throw new OmegaAgentCompositionError(
        "benchmark_capability_not_shared",
        `Parity mode rejects benchmark-side ${requirement.label} unless the shared controller declares capability ${requirement.capability}.`,
        "parityMode.benchmarkSide"
      );
    }
  }
}

/** Build a deterministic, structured static composition reference. It is not run evidence. */
export function createOmegaAgentCompositionReference(
  input: OmegaAgentCompositionReferenceInput
): OmegaAgentCompositionReference {
  const root = requireRecord(input, "referenceInput");
  assertExactKeys(
    root,
    [
      "controller",
      "turnSemantics",
      "delegation",
      "organProfile",
      "policy",
      "evidenceIdentityScheme",
      "executionMode",
      "benchmarkSide",
      "surface"
    ],
    [],
    "referenceInput"
  );

  const controller = requireRecord(root.controller, "controller");
  assertExactKeys(controller, ["protocol", "buildId", "capabilities"], [], "controller");
  const controllerCapabilities = normalizeIdentityStringSet(
    controller.capabilities,
    "controller.capabilities"
  );

  const executionMode = validateExecutionMode(root.executionMode, "executionMode");
  const benchmarkSide = validateBenchmarkSide(root.benchmarkSide, "benchmarkSide");
  assertOmegaAgentCompositionMode({
    executionMode,
    controllerCapabilities,
    benchmarkSide
  });

  const turnSemantics = requireRecord(root.turnSemantics, "turnSemantics");
  assertExactKeys(turnSemantics, ["schema", "config"], [], "turnSemantics");
  const delegation = requireRecord(root.delegation, "delegation");
  assertExactKeys(delegation, ["mechanismId", "config"], [], "delegation");
  const organProfile = requireRecord(root.organProfile, "organProfile");
  assertExactKeys(organProfile, ["profileId", "resolvedOrgans"], [], "organProfile");
  const policy = requireRecord(root.policy, "policy");
  assertExactKeys(policy, ["schema", "document"], [], "policy");

  if (!Array.isArray(organProfile.resolvedOrgans)) {
    throw new OmegaAgentCompositionError(
      "missing_identity_field",
      "Resolved organs must be an explicit array.",
      "organProfile.resolvedOrgans"
    );
  }

  const composition: OmegaAgentCompositionIdentity = {
    controller: {
      protocol: requireIdentityString(controller.protocol, "controller.protocol"),
      buildId: requireIdentityString(controller.buildId, "controller.buildId"),
      capabilities: controllerCapabilities
    },
    turnSemantics: {
      schema: requireIdentityString(turnSemantics.schema, "turnSemantics.schema"),
      configHash: hashOmegaAgentCompositionJson(turnSemantics.config)
    },
    delegation: {
      mechanismId: requireIdentityString(delegation.mechanismId, "delegation.mechanismId"),
      configHash: hashOmegaAgentCompositionJson(delegation.config)
    },
    organProfile: {
      profileId: requireIdentityString(organProfile.profileId, "organProfile.profileId"),
      resolvedOrgansHash: hashOmegaAgentCompositionSet(
        organProfile.resolvedOrgans as readonly OmegaAgentCompositionJsonValue[]
      )
    },
    policy: {
      schema: requireIdentityString(policy.schema, "policy.schema"),
      documentHash: hashOmegaAgentCompositionJson(policy.document)
    },
    evidenceIdentityScheme: requireIdentityString(
      root.evidenceIdentityScheme,
      "evidenceIdentityScheme"
    ),
    executionMode
  };

  const surfaceInput = requireRecord(root.surface, "surface");
  assertExactKeys(
    surfaceInput,
    [
      "surfaceName",
      "promptHash",
      "toolInventory",
      "sandboxId",
      "approvalMode",
      "durabilityBackend",
      "rsiEnabled"
    ],
    [],
    "surface"
  );
  if (typeof surfaceInput.rsiEnabled !== "boolean") {
    throw new OmegaAgentCompositionError(
      "unknown_identity_value",
      "Composition surface RSI declaration must be boolean.",
      "surface.rsiEnabled"
    );
  }
  if (!Array.isArray(surfaceInput.toolInventory)) {
    throw new OmegaAgentCompositionError(
      "missing_identity_field",
      "Composition surface tool inventory must be an explicit array.",
      "surface.toolInventory"
    );
  }

  const surface: OmegaAgentSurfaceReference = {
    surfaceName: requireIdentityString(surfaceInput.surfaceName, "surface.surfaceName"),
    promptHash: requireHash(surfaceInput.promptHash, "surface.promptHash"),
    toolInventoryHash: hashOmegaAgentCompositionToolInventory(
      surfaceInput.toolInventory as readonly OmegaAgentCompositionToolIdentityInput[]
    ),
    sandboxId: requireIdentityString(surfaceInput.sandboxId, "surface.sandboxId"),
    approvalMode: requireIdentityString(surfaceInput.approvalMode, "surface.approvalMode"),
    durabilityBackend: requireIdentityString(
      surfaceInput.durabilityBackend,
      "surface.durabilityBackend"
    ),
    rsiEnabled: surfaceInput.rsiEnabled
  };

  return {
    protocol: OMEGA_AGENT_COMPOSITION_REFERENCE_PROTOCOL,
    compositionFingerprint: emitCompositionFingerprint(composition),
    composition,
    surface
  };
}

/**
 * Map core's canonical controller receipt into a static composition reference without asking
 * each surface to independently reconstruct controller and turn semantics.
 */
export function createOmegaAgentCompositionReferenceFromCanonicalControllerReceipt(
  input: OmegaAgentCompositionFromCanonicalControllerReceiptInput
): OmegaAgentCompositionReference {
  const root = requireRecord(input, "canonicalControllerReferenceInput");
  assertExactKeys(
    root,
    [
      "controllerReceipt",
      "controllerCapabilities",
      "resolvedOrgans",
      "delegation",
      "policy",
      "evidenceIdentityScheme",
      "surface"
    ],
    [],
    "canonicalControllerReferenceInput"
  );
  const controllerReceipt = validateCanonicalControllerReceipt(
    root.controllerReceipt,
    "canonicalControllerReferenceInput.controllerReceipt"
  );

  return createOmegaAgentCompositionReference({
    controller: {
      protocol: controllerReceipt.protocol,
      // Deliberately stable across runs/configurations; the controller receipt fingerprint is not a build id.
      buildId: `${controllerReceipt.protocol}+${controllerReceipt.identity.runtime.version}`,
      capabilities: root.controllerCapabilities as readonly string[]
    },
    turnSemantics: {
      schema: controllerReceipt.identity.scheduling.turns.policy,
      config: {
        scheduling: controllerReceipt.identity.scheduling,
        budgetMode: controllerReceipt.identity.budgetMode,
        transportPolicy: controllerReceipt.identity.transportPolicy as unknown as OmegaAgentCompositionJsonValue,
        resolvedRuntime: controllerReceipt.identity.resolvedRuntime as unknown as OmegaAgentCompositionJsonValue
      }
    },
    delegation: root.delegation as OmegaAgentCompositionReferenceInput["delegation"],
    organProfile: {
      profileId: controllerReceipt.identity.organProfileId,
      resolvedOrgans: root.resolvedOrgans as readonly OmegaAgentCompositionJsonValue[]
    },
    policy: root.policy as OmegaAgentCompositionReferenceInput["policy"],
    evidenceIdentityScheme: root.evidenceIdentityScheme as string,
    executionMode: OMEGA_AGENT_COMPOSITION_EXECUTION_MODE,
    benchmarkSide: {
      decomposition: false,
      adversarialVerification: false,
      proofSearch: false
    },
    surface: root.surface as OmegaAgentCompositionReferenceInput["surface"]
  });
}

/** Recompute the protocol-domain-separated fingerprint for a static composition identity. */
export function fingerprintOmegaAgentCompositionIdentity(
  identity: OmegaAgentCompositionIdentity
): OmegaAgentCompositionHash {
  return emitCompositionFingerprint(validateCompositionIdentity(identity, "composition"));
}

/** Parse and fully validate a static composition reference. Unknown or missing fields fail closed. */
export function parseOmegaAgentCompositionReference(value: unknown): OmegaAgentCompositionReference {
  if (value === undefined) {
    throw new OmegaAgentCompositionError(
      "fingerprint_emission_failed",
      "Composition reference is missing."
    );
  }
  const root = requireRecord(value, "reference", "invalid_reference");
  if (!Object.prototype.hasOwnProperty.call(root, "compositionFingerprint")) {
    throw new OmegaAgentCompositionError(
      "fingerprint_emission_failed",
      "Composition reference did not emit a composition fingerprint.",
      "reference.compositionFingerprint"
    );
  }
  assertExactKeys(root, REFERENCE_KEYS, [], "reference");
  if (root.protocol !== OMEGA_AGENT_COMPOSITION_REFERENCE_PROTOCOL) {
    throw new OmegaAgentCompositionError(
      "unsupported_protocol",
      `Composition reference protocol must be ${OMEGA_AGENT_COMPOSITION_REFERENCE_PROTOCOL}.`,
      "reference.protocol"
    );
  }

  const composition = validateCompositionIdentity(root.composition, "reference.composition");
  const compositionFingerprint = requireFingerprint(
    root.compositionFingerprint,
    "reference.compositionFingerprint"
  );
  const expectedFingerprint = emitCompositionFingerprint(composition);
  if (compositionFingerprint !== expectedFingerprint) {
    throw new OmegaAgentCompositionError(
      "fingerprint_mismatch",
      "Composition reference fingerprint does not match its composition.",
      "reference.compositionFingerprint"
    );
  }

  return {
    protocol: OMEGA_AGENT_COMPOSITION_REFERENCE_PROTOCOL,
    compositionFingerprint,
    composition,
    surface: validateSurfaceReference(root.surface, "reference.surface")
  };
}

/** Parse JSON and then apply the same fail-closed composition-reference validation. */
export function parseOmegaAgentCompositionReferenceJson(json: string): OmegaAgentCompositionReference {
  if (typeof json !== "string" || json.length === 0) {
    throw new OmegaAgentCompositionError(
      "invalid_reference",
      "Composition reference JSON must be a non-empty string."
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(json) as unknown;
  } catch (error) {
    throw new OmegaAgentCompositionError(
      "invalid_reference",
      "Composition reference JSON could not be parsed.",
      undefined,
      error
    );
  }
  return parseOmegaAgentCompositionReference(value);
}

/** Canonical validated JSON; suitable for transport and deterministic snapshots. */
export function omegaAgentCompositionReferenceToJson(reference: OmegaAgentCompositionReference): string {
  return canonicalizeOmegaAgentCompositionJson(parseOmegaAgentCompositionReference(reference));
}

/**
 * Compare two static composition references. Surface drift is reported separately.
 */
export function compareOmegaAgentCompositionReferences(
  leftReference: OmegaAgentCompositionReference,
  rightReference: OmegaAgentCompositionReference
): OmegaAgentCompositionComparison {
  const left = parseOmegaAgentCompositionReference(leftReference);
  const right = parseOmegaAgentCompositionReference(rightReference);
  const compositionFingerprintMatch = left.compositionFingerprint === right.compositionFingerprint;
  const compositionDifferences = collectCompositionIdentityDifferences(
    left.composition,
    right.composition
  );
  const surfaceDifferences = collectSurfaceReferenceDifferences(
    left.surface,
    right.surface
  );
  const classification = compositionFingerprintMatch
    ? "same-composition" as const
    : "different-composition" as const;
  const identityExplanation = compositionFingerprintMatch
    ? "same composition: fingerprint matches"
    : `different composition: fingerprint differs${
        compositionDifferences.length > 0
          ? ` (${compositionDifferences.join(", ")})`
          : ""
      }`;
  const surfaceExplanation = surfaceDifferences.length === 0
    ? "surface declarations match"
    : `surface declaration differences: ${surfaceDifferences
        .map((difference) => difference.field)
        .join(", ")}`;

  return {
    classification,
    sameComposition: compositionFingerprintMatch,
    compositionFingerprintMatch,
    compositionDifferences,
    surfaceDifferences,
    explanation: `${identityExplanation}; ${surfaceExplanation}.`
  };
}

function normalizeCanonicalJson(
  value: unknown,
  path: string,
  ancestors: WeakSet<object>
): OmegaAgentCompositionJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new OmegaAgentCompositionError(
        "invalid_canonical_json",
        `Canonical composition JSON rejects non-finite numbers at ${path}.`,
        path
      );
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object") {
    throw new OmegaAgentCompositionError(
      "invalid_canonical_json",
      `Canonical composition JSON rejects ${typeof value} at ${path}.`,
      path
    );
  }
  if (ancestors.has(value)) {
    throw new OmegaAgentCompositionError(
      "invalid_canonical_json",
      `Canonical composition JSON rejects cycles at ${path}.`,
      path
    );
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const result: OmegaAgentCompositionJsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
          throw new OmegaAgentCompositionError(
            "invalid_canonical_json",
            `Canonical composition JSON rejects sparse arrays at ${path}[${index}].`,
            `${path}[${index}]`
          );
        }
        result.push(normalizeCanonicalJson(value[index], `${path}[${index}]`, ancestors));
      }
      return result;
    }

    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new OmegaAgentCompositionError(
        "invalid_canonical_json",
        `Canonical composition JSON rejects non-plain objects at ${path}.`,
        path
      );
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new OmegaAgentCompositionError(
        "invalid_canonical_json",
        `Canonical composition JSON rejects symbol keys at ${path}.`,
        path
      );
    }

    const result: Record<string, OmegaAgentCompositionJsonValue> = Object.create(null) as Record<
      string,
      OmegaAgentCompositionJsonValue
    >;
    for (const key of Object.keys(value).sort(compareStrings)) {
      let child: unknown;
      try {
        child = (value as Record<string, unknown>)[key];
      } catch (error) {
        throw new OmegaAgentCompositionError(
          "invalid_canonical_json",
          `Canonical composition JSON could not read ${path}.${key}.`,
          `${path}.${key}`,
          error
        );
      }
      result[key] = normalizeCanonicalJson(child, `${path}.${key}`, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function validateExecutionMode(value: unknown, path: string): OmegaAgentCompositionExecutionMode {
  const mode = requireRecord(value, path);
  assertExactKeys(mode, ["bridge", "relay", "replay"], [], path);
  if (mode.bridge !== OMEGA_AGENT_COMPOSITION_EXECUTION_MODE.bridge) {
    throw new OmegaAgentCompositionError(
      "alternate_bridge",
      "Parity mode requires the standard bridge.",
      `${path}.bridge`
    );
  }
  if (mode.relay !== OMEGA_AGENT_COMPOSITION_EXECUTION_MODE.relay) {
    throw new OmegaAgentCompositionError(
      "multi_model_relay",
      "Parity mode requires a single relay and rejects multi-model relay.",
      `${path}.relay`
    );
  }
  if (mode.replay !== OMEGA_AGENT_COMPOSITION_EXECUTION_MODE.replay) {
    throw new OmegaAgentCompositionError(
      "replay_not_allowed",
      "Parity mode does not allow replay.",
      `${path}.replay`
    );
  }
  return OMEGA_AGENT_COMPOSITION_EXECUTION_MODE;
}

function validateBenchmarkSide(
  value: unknown,
  path: string
): OmegaAgentCompositionBenchmarkSideDeclaration {
  const benchmarkSide = requireRecord(value, path);
  assertExactKeys(
    benchmarkSide,
    ["decomposition", "adversarialVerification", "proofSearch"],
    [],
    path
  );
  for (const key of ["decomposition", "adversarialVerification", "proofSearch"] as const) {
    if (typeof benchmarkSide[key] !== "boolean") {
      throw new OmegaAgentCompositionError(
        "unknown_identity_value",
        `Parity benchmark-side declaration ${key} must be boolean.`,
        `${path}.${key}`
      );
    }
  }
  return {
    decomposition: benchmarkSide.decomposition as boolean,
    adversarialVerification: benchmarkSide.adversarialVerification as boolean,
    proofSearch: benchmarkSide.proofSearch as boolean
  };
}

function validateCompositionIdentity(value: unknown, path: string): OmegaAgentCompositionIdentity {
  const identity = requireRecord(value, path, "invalid_reference");
  assertExactKeys(identity, COMPOSITION_IDENTITY_KEYS, [], path);

  const controller = requireRecord(identity.controller, `${path}.controller`, "invalid_reference");
  assertExactKeys(controller, ["protocol", "buildId", "capabilities"], [], `${path}.controller`);
  const turnSemantics = requireRecord(
    identity.turnSemantics,
    `${path}.turnSemantics`,
    "invalid_reference"
  );
  assertExactKeys(turnSemantics, ["schema", "configHash"], [], `${path}.turnSemantics`);
  const delegation = requireRecord(identity.delegation, `${path}.delegation`, "invalid_reference");
  assertExactKeys(delegation, ["mechanismId", "configHash"], [], `${path}.delegation`);
  const organProfile = requireRecord(
    identity.organProfile,
    `${path}.organProfile`,
    "invalid_reference"
  );
  assertExactKeys(organProfile, ["profileId", "resolvedOrgansHash"], [], `${path}.organProfile`);
  const policy = requireRecord(identity.policy, `${path}.policy`, "invalid_reference");
  assertExactKeys(policy, ["schema", "documentHash"], [], `${path}.policy`);

  const capabilities = normalizeIdentityStringSet(
    controller.capabilities,
    `${path}.controller.capabilities`
  );
  if (!arraysEqual(capabilities, controller.capabilities)) {
    throw new OmegaAgentCompositionError(
      "invalid_reference",
      "Composition reference controller capabilities must be sorted and deduplicated.",
      `${path}.controller.capabilities`
    );
  }

  return {
    controller: {
      protocol: requireIdentityString(controller.protocol, `${path}.controller.protocol`),
      buildId: requireIdentityString(controller.buildId, `${path}.controller.buildId`),
      capabilities
    },
    turnSemantics: {
      schema: requireIdentityString(turnSemantics.schema, `${path}.turnSemantics.schema`),
      configHash: requireHash(turnSemantics.configHash, `${path}.turnSemantics.configHash`)
    },
    delegation: {
      mechanismId: requireIdentityString(
        delegation.mechanismId,
        `${path}.delegation.mechanismId`
      ),
      configHash: requireHash(delegation.configHash, `${path}.delegation.configHash`)
    },
    organProfile: {
      profileId: requireIdentityString(organProfile.profileId, `${path}.organProfile.profileId`),
      resolvedOrgansHash: requireHash(
        organProfile.resolvedOrgansHash,
        `${path}.organProfile.resolvedOrgansHash`
      )
    },
    policy: {
      schema: requireIdentityString(policy.schema, `${path}.policy.schema`),
      documentHash: requireHash(policy.documentHash, `${path}.policy.documentHash`)
    },
    evidenceIdentityScheme: requireIdentityString(
      identity.evidenceIdentityScheme,
      `${path}.evidenceIdentityScheme`
    ),
    executionMode: validateExecutionMode(identity.executionMode, `${path}.executionMode`)
  };
}

function validateSurfaceReference(value: unknown, path: string): OmegaAgentSurfaceReference {
  const surface = requireRecord(value, path, "invalid_reference");
  assertExactKeys(surface, SURFACE_KEYS, [], path);
  if (typeof surface.rsiEnabled !== "boolean") {
    throw new OmegaAgentCompositionError(
      "unknown_identity_value",
      "Parity RSI declaration must be boolean.",
      `${path}.rsiEnabled`
    );
  }
  return {
    surfaceName: requireIdentityString(surface.surfaceName, `${path}.surfaceName`),
    promptHash: requireHash(surface.promptHash, `${path}.promptHash`),
    toolInventoryHash: requireHash(surface.toolInventoryHash, `${path}.toolInventoryHash`),
    sandboxId: requireIdentityString(surface.sandboxId, `${path}.sandboxId`),
    approvalMode: requireIdentityString(surface.approvalMode, `${path}.approvalMode`),
    durabilityBackend: requireIdentityString(
      surface.durabilityBackend,
      `${path}.durabilityBackend`
    ),
    rsiEnabled: surface.rsiEnabled
  };
}

function validateCanonicalControllerReceipt(
  value: unknown,
  path: string
): CanonicalAgentControllerReceipt {
  const receipt = requireRecord(value, path, "invalid_reference");
  assertExactKeys(receipt, ["protocol", "version", "identity", "fingerprint"], [], path);
  if (
    receipt.protocol !== OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL ||
    receipt.version !== OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION
  ) {
    throw new OmegaAgentCompositionError(
      "unsupported_protocol",
      `Canonical controller receipt must use ${OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL} version ${OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION}.`,
      path
    );
  }

  const identity = requireRecord(receipt.identity, `${path}.identity`, "invalid_reference");
  assertExactKeys(
    identity,
    ["runtime", "scheduling", "organProfileId", "budgetMode", "transportPolicy", "resolvedRuntime"],
    [],
    `${path}.identity`
  );
  const runtime = requireRecord(identity.runtime, `${path}.identity.runtime`, "invalid_reference");
  assertExactKeys(runtime, ["engine", "version"], [], `${path}.identity.runtime`);
  if (
    runtime.engine !== OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE ||
    runtime.version !== OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION
  ) {
    throw new OmegaAgentCompositionError(
      "unsupported_protocol",
      "Canonical controller receipt uses an unsupported runtime identity.",
      `${path}.identity.runtime`
    );
  }

  const scheduling = requireRecord(
    identity.scheduling,
    `${path}.identity.scheduling`,
    "invalid_reference"
  );
  assertExactKeys(scheduling, ["turns", "tools"], [], `${path}.identity.scheduling`);
  const turns = requireRecord(
    scheduling.turns,
    `${path}.identity.scheduling.turns`,
    "invalid_reference"
  );
  assertExactKeys(turns, ["policy", "maxTurns"], [], `${path}.identity.scheduling.turns`);
  if (turns.policy !== OMEGA_CANONICAL_AGENT_CONTROLLER_TURN_POLICY) {
    throw new OmegaAgentCompositionError(
      "unsupported_protocol",
      "Canonical controller receipt uses an unsupported turn policy.",
      `${path}.identity.scheduling.turns.policy`
    );
  }
  const maxTurns = requirePositiveSafeInteger(
    turns.maxTurns,
    `${path}.identity.scheduling.turns.maxTurns`
  );

  const tools = requireRecord(
    scheduling.tools,
    `${path}.identity.scheduling.tools`,
    "invalid_reference"
  );
  assertExactKeys(
    tools,
    ["policy", "defaultConcurrency", "agentConcurrencyOverride"],
    [],
    `${path}.identity.scheduling.tools`
  );
  if (
    tools.policy !== OMEGA_CANONICAL_AGENT_CONTROLLER_TOOL_POLICY ||
    tools.agentConcurrencyOverride !== true
  ) {
    throw new OmegaAgentCompositionError(
      "unsupported_protocol",
      "Canonical controller receipt uses unsupported tool scheduling semantics.",
      `${path}.identity.scheduling.tools`
    );
  }
  const defaultConcurrency = requirePositiveSafeInteger(
    tools.defaultConcurrency,
    `${path}.identity.scheduling.tools.defaultConcurrency`
  );
  const transportPolicy = validateCanonicalTransportPolicy(
    identity.transportPolicy,
    `${path}.identity.transportPolicy`
  );

  const resolvedRuntime = validateCanonicalResolvedRuntimeManifest(
    identity.resolvedRuntime,
    `${path}.identity.resolvedRuntime`
  );
  const normalizedIdentity = {
    runtime: {
      engine: OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE,
      version: OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION
    },
    scheduling: {
      turns: {
        policy: OMEGA_CANONICAL_AGENT_CONTROLLER_TURN_POLICY,
        maxTurns
      },
      tools: {
        policy: OMEGA_CANONICAL_AGENT_CONTROLLER_TOOL_POLICY,
        defaultConcurrency,
        agentConcurrencyOverride: true as const
      }
    },
    organProfileId: requireIdentityString(
      identity.organProfileId,
      `${path}.identity.organProfileId`
    ),
    budgetMode: requireIdentityString(identity.budgetMode, `${path}.identity.budgetMode`),
    transportPolicy,
    resolvedRuntime
  };
  const fingerprint = requireHash(receipt.fingerprint, `${path}.fingerprint`);
  const expectedFingerprint = hashOmegaAgentCompositionJson({
    protocol: OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
    version: OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION,
    identity: normalizedIdentity
  });
  if (fingerprint !== expectedFingerprint) {
    throw new OmegaAgentCompositionError(
      "fingerprint_mismatch",
      "Canonical controller receipt fingerprint does not match its identity.",
      `${path}.fingerprint`
    );
  }

  return {
    protocol: OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
    version: OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION,
    identity: normalizedIdentity,
    fingerprint
  };
}

function validateCanonicalTransportPolicy(
  value: unknown,
  path: string
): CanonicalAgentControllerReceipt["identity"]["transportPolicy"] {
  const policy = requireRecord(value, path, "invalid_reference");
  assertExactKeys(policy, ["protocol", "maxRetries", "baseDelayMs", "maxDelayMs"], ["totalRetryBudgetMs"], path);
  if (policy.protocol !== OMEGA_MODEL_RETRY_PROTOCOL) {
    throw new OmegaAgentCompositionError("unsupported_protocol", "Canonical controller receipt uses an unsupported transport policy.", `${path}.protocol`);
  }
  const maxRetries = requireNonNegativeSafeInteger(policy.maxRetries, `${path}.maxRetries`);
  const baseDelayMs = requireNonNegativeFiniteNumber(policy.baseDelayMs, `${path}.baseDelayMs`);
  const maxDelayMs = requireNonNegativeFiniteNumber(policy.maxDelayMs, `${path}.maxDelayMs`);
  if (maxDelayMs < baseDelayMs) {
    throw new OmegaAgentCompositionError("invalid_reference", "Canonical controller transport maxDelayMs must be at least baseDelayMs.", path);
  }
  const budget = Object.hasOwn(policy, "totalRetryBudgetMs")
    ? { totalRetryBudgetMs: requireNonNegativeFiniteNumber(policy.totalRetryBudgetMs, `${path}.totalRetryBudgetMs`) }
    : {};
  return { protocol: OMEGA_MODEL_RETRY_PROTOCOL, maxRetries, baseDelayMs, maxDelayMs, ...budget };
}

function validateCanonicalResolvedRuntimeManifest(
  value: unknown,
  path: string
): CanonicalResolvedRuntimeManifest {
  const manifest = requireRecord(value, path, "invalid_reference");
  assertExactKeys(manifest, ["organs", "approval", "memory", "sandbox", "policy"], [], path);
  if (!Array.isArray(manifest.organs)) {
    throw new OmegaAgentCompositionError("invalid_reference", "Resolved runtime organs must be an array.", `${path}.organs`);
  }
  const organs = manifest.organs.map((value, index) => {
    const organ = requireRecord(value, `${path}.organs[${index}]`, "invalid_reference");
    assertExactKeys(organ, ["id", "config"], [], `${path}.organs[${index}]`);
    const config = normalizeCanonicalJson(organ.config, `${path}.organs[${index}].config`, new WeakSet());
    assertSecretFreeRuntimeManifestValue(config, `${path}.organs[${index}].config`);
    return {
      id: requireIdentityString(organ.id, `${path}.organs[${index}].id`),
      config
    };
  }).sort((left, right) => left.id.localeCompare(right.id));
  if (new Set(organs.map((organ) => organ.id)).size !== organs.length) {
    throw new OmegaAgentCompositionError("invalid_reference", "Resolved runtime organs must not contain duplicates.", `${path}.organs`);
  }
  const approval = requireRecord(manifest.approval, `${path}.approval`, "invalid_reference");
  assertExactKeys(approval, ["mode", "riskThreshold"], [], `${path}.approval`);
  const memory = requireRecord(manifest.memory, `${path}.memory`, "invalid_reference");
  assertExactKeys(memory, ["mode", "durability"], [], `${path}.memory`);
  const sandbox = requireRecord(manifest.sandbox, `${path}.sandbox`, "invalid_reference");
  assertExactKeys(sandbox, ["kind"], [], `${path}.sandbox`);
  const policy = requireRecord(manifest.policy, `${path}.policy`, "invalid_reference");
  assertExactKeys(policy, ["mode", "budgetMode"], [], `${path}.policy`);
  return {
    organs,
    approval: {
      mode: requireIdentityString(approval.mode, `${path}.approval.mode`),
      riskThreshold: requireIdentityString(approval.riskThreshold, `${path}.approval.riskThreshold`)
    },
    memory: {
      mode: requireIdentityString(memory.mode, `${path}.memory.mode`),
      durability: requireIdentityString(memory.durability, `${path}.memory.durability`)
    },
    sandbox: { kind: requireIdentityString(sandbox.kind, `${path}.sandbox.kind`) },
    policy: {
      mode: requireIdentityString(policy.mode, `${path}.policy.mode`),
      budgetMode: requireIdentityString(policy.budgetMode, `${path}.policy.budgetMode`)
    }
  };
}

function assertSecretFreeRuntimeManifestValue(value: OmegaAgentCompositionJsonValue, path: string): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSecretFreeRuntimeManifestValue(item, `${path}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_RUNTIME_MANIFEST_KEYS.test(key)) {
      throw new OmegaAgentCompositionError(
        "invalid_reference",
        "Canonical controller runtime manifests must not contain credentials.",
        `${path}.${key}`
      );
    }
    assertSecretFreeRuntimeManifestValue(child, `${path}.${key}`);
  }
}

function harnessOrganConfig(
  profile: HarnessProfile,
  id: string,
  executedVerification: HarnessExecutedVerificationIdentity
): OmegaAgentCompositionJsonValue {
  const organs = profile.organs;
  switch (id) {
    case "contextManager":
      return organs.contextManager === false ? { enabled: true } : {
        metacognition: organs.contextManager.metacognition,
        engageMinTokens: organs.contextManager.engageMinTokens,
        ...(organs.contextManager.windowMax === undefined ? {} : { windowMax: organs.contextManager.windowMax }),
        ...(organs.contextManager.admitToolResults === undefined
          ? {}
          : { admitToolResults: organs.contextManager.admitToolResults })
      };
    case "curiosity":
      return organs.curiosity === false ? { enabled: true } : { baseSeed: organs.curiosity.baseSeed };
    case "toolSkill":
      return { enabled: organs.toolSkill };
    case "toolForge":
      return { enabled: organs.toolForgeHints };
    case "toolForgeEngine":
      return organs.toolForgeEngine === false
        ? { enabled: true }
        : { maxForgesPerRun: organs.toolForgeEngine.maxForgesPerRun };
    case "foraging":
      return organs.foraging === false
        ? { enabled: true }
        : {
            maxForagesPerRun: organs.foraging.maxForagesPerRun,
            relevanceJudge: organs.foraging.relevanceJudge
          };
    case "pressure":
      return { enabled: organs.pressure };
    case "embodiment":
      return {
        enabled: organs.embodiment,
        embodiedCuriosity: organs.embodiedCuriosity
      };
    case "rotDetector":
      return { enabled: organs.rotDetector };
    case "adversarialVerify":
      return organs.adversarialVerify === false
        ? { enabled: true }
        : {
            maxRetries: organs.adversarialVerify.maxRetries,
            verificationMode: profile.verificationMode ?? "model-skeptic",
            ...(organs.adversarialVerify.mode === "executed_spec"
              ? {
                  isolationUnavailable: executedVerification.isolationUnavailable,
                  verifierImplementationId: executedVerification.verifierImplementationId,
                  // Only when declared, like the settings below: unset is core's default, `fail_closed`.
                  ...(organs.adversarialVerify.exhaustion !== undefined ? { exhaustion: organs.adversarialVerify.exhaustion } : {})
                }
              : {}),
            ...(organs.adversarialVerify.onError !== undefined
              ? { onError: organs.adversarialVerify.onError }
              : {}),
            // Only when declared, so the manifests of profiles that never set it do not move; unset is core's default (on).
            ...(organs.adversarialVerify.mode !== "executed_spec" && organs.adversarialVerify.continueOnRefutation !== undefined
              ? { continueOnRefutation: organs.adversarialVerify.continueOnRefutation === false ? false as const : { maxContinuations: organs.adversarialVerify.continueOnRefutation.maxContinuations } }
              : {}),
            // Also only when declared: the skeptic's eligibility and compact verdict settings.
            ...(organs.adversarialVerify.mode !== "executed_spec" && organs.adversarialVerify.eligibility !== undefined
              ? { eligibility: organs.adversarialVerify.eligibility }
              : {}),
            ...(organs.adversarialVerify.mode !== "executed_spec" && organs.adversarialVerify.compactVerdict !== undefined
              ? { compactVerdict: organs.adversarialVerify.compactVerdict }
              : {})
          };
    default:
      // The runtime may gain a safe, profile-independent organ before this helper is updated.
      return { enabled: true };
  }
}

function defaultManifestExecutedVerificationIdentity(
  profile: HarnessProfile
): HarnessExecutedVerificationIdentity {
  // Read the profile's DECLARED policy. This previously compared `profile.id` against alpha's id, so
  // a resolved manifest for a renamed alpha composition reported `abstain` purely because of a string.
  const declared = declaredExecutedVerificationIsolationPolicy(profile);
  if (declared === undefined) {
    return { isolationUnavailable: "not-applicable", verifierImplementationId: "not-applicable" };
  }
  return {
    isolationUnavailable: declared,
    verifierImplementationId: "omega-executed-verifier/unavailable/v1"
  };
}

function emitCompositionFingerprint(identity: OmegaAgentCompositionIdentity): OmegaAgentCompositionHash {
  try {
    return hashOmegaAgentCompositionJson({
      protocol: OMEGA_AGENT_COMPOSITION_REFERENCE_PROTOCOL,
      composition: identity
    });
  } catch (error) {
    if (error instanceof OmegaAgentCompositionError && error.code === "invalid_canonical_json") {
      throw error;
    }
    if (error instanceof OmegaAgentCompositionError && error.code === "fingerprint_emission_failed") {
      throw error;
    }
    throw new OmegaAgentCompositionError(
      "fingerprint_emission_failed",
      "Parity shared fingerprint emission failed.",
      "compositionFingerprint",
      error
    );
  }
}

function normalizeIdentityStringSet(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new OmegaAgentCompositionError(
      "missing_identity_field",
      `Parity identity field ${path} must be an explicit array.`,
      path
    );
  }
  return [...new Set(value.map((item, index) => requireIdentityString(item, `${path}[${index}]`)))]
    .sort(compareStrings);
}

function requireIdentityString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    throw new OmegaAgentCompositionError(
      "missing_identity_field",
      `Parity identity field ${path} must be a non-empty, trimmed string.`,
      path
    );
  }
  if (UNKNOWN_IDENTITY_PATTERN.test(value)) {
    throw new OmegaAgentCompositionError(
      "unknown_identity_value",
      `Parity identity field ${path} cannot be an unknown placeholder.`,
      path
    );
  }
  return value;
}

function requireHash(value: unknown, path: string): OmegaAgentCompositionHash {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new OmegaAgentCompositionError(
      "invalid_hash",
      `Parity hash field ${path} must be a lowercase 64-hex SHA-256 digest.`,
      path
    );
  }
  return value;
}

function requirePositiveSafeInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new OmegaAgentCompositionError(
      "unknown_identity_value",
      `Parity identity field ${path} must be a positive safe integer.`,
      path
    );
  }
  return value;
}

function requireNonNegativeSafeInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new OmegaAgentCompositionError("invalid_reference", `Parity identity field ${path} must be a non-negative safe integer.`, path);
  }
  return value;
}

function requireNonNegativeFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new OmegaAgentCompositionError("invalid_reference", `Parity identity field ${path} must be a non-negative finite number.`, path);
  }
  return value;
}

function requireFingerprint(value: unknown, path: string): OmegaAgentCompositionHash {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new OmegaAgentCompositionError(
      "fingerprint_emission_failed",
      "Composition reference did not emit a valid composition fingerprint.",
      path
    );
  }
  return value;
}

function requireRecord(
  value: unknown,
  path: string,
  code: OmegaAgentCompositionErrorCode = "missing_identity_field"
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new OmegaAgentCompositionError(
      code,
      `Parity field ${path} must be an object.`,
      path
    );
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new OmegaAgentCompositionError(
      code,
      `Parity field ${path} must be a plain object.`,
      path
    );
  }
  return value as Record<string, unknown>;
}

function assertExactKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  path: string
): void {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new OmegaAgentCompositionError(
        "missing_identity_field",
        `Parity identity is missing required field ${path}.${key}.`,
        `${path}.${key}`
      );
    }
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new OmegaAgentCompositionError(
        "unknown_identity_field",
        `Parity identity contains unknown field ${path}.${key}.`,
        `${path}.${key}`
      );
    }
  }
}

function collectCompositionIdentityDifferences(
  left: OmegaAgentCompositionIdentity,
  right: OmegaAgentCompositionIdentity
): readonly string[] {
  const differences: string[] = [];
  collectJsonDifferences(
    left as unknown as OmegaAgentCompositionJsonValue,
    right as unknown as OmegaAgentCompositionJsonValue,
    "",
    differences
  );
  return differences;
}

function collectJsonDifferences(
  left: OmegaAgentCompositionJsonValue,
  right: OmegaAgentCompositionJsonValue,
  path: string,
  differences: string[]
): void {
  if (canonicalizeOmegaAgentCompositionJson(left) === canonicalizeOmegaAgentCompositionJson(right)) return;
  if (isJsonRecord(left) && isJsonRecord(right)) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(compareStrings);
    for (const key of keys) {
      const childPath = path.length === 0 ? key : `${path}.${key}`;
      if (!(key in left) || !(key in right)) {
        differences.push(childPath);
        continue;
      }
      collectJsonDifferences(left[key]!, right[key]!, childPath, differences);
    }
    return;
  }
  differences.push(path);
}

function collectSurfaceReferenceDifferences(
  left: OmegaAgentSurfaceReference,
  right: OmegaAgentSurfaceReference
): readonly OmegaAgentSurfaceReferenceDifference[] {
  const fields: readonly OmegaAgentSurfaceReferenceField[] = SURFACE_KEYS;
  const differences: OmegaAgentSurfaceReferenceDifference[] = [];
  for (const field of fields) {
    if (left[field] !== right[field]) {
      differences.push({ field, left: left[field], right: right[field] });
    }
  }
  return differences;
}

function isJsonRecord(
  value: OmegaAgentCompositionJsonValue
): value is { readonly [key: string]: OmegaAgentCompositionJsonValue } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function arraysEqual(left: readonly string[], right: unknown): boolean {
  return Array.isArray(right) &&
    left.length === right.length &&
    left.every((item, index) => item === right[index]);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

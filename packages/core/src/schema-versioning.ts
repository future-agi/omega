/**
 * Schema versions for Omega's portable artifacts, and migration plans for artifacts written against an
 * older, newer or missing version.
 *
 * Every artifact kind (agent spec, workflow, eval suite, release record and the rest) is listed in
 * `OMEGA_SCHEMA_ARTIFACTS` with its current version, stability and the gates a migration must pass. An
 * artifact declares its version in `metadata.omegaSchemaVersion`. `planOmegaSchemaMigration` compares
 * that with the runtime's version and returns a plan; nothing here rewrites an artifact.
 * `omega schema migration-plan` prints the same plan.
 */

import type { JsonObject } from "./types.js";

/**
 * The schema version this runtime writes and reads, as a `YYYY-MM-DD` date. Every artifact kind in
 * `OMEGA_SCHEMA_ARTIFACTS` is at this version.
 */
export const OMEGA_SCHEMA_VERSION = "2026-05-25";
/** The metadata key an artifact uses to declare its schema version: `omegaSchemaVersion`. */
export const OMEGA_SCHEMA_VERSION_METADATA_KEY = "omegaSchemaVersion";
/** The metadata key an artifact uses to declare its artifact kind: `omegaSchemaArtifactKind`. */
export const OMEGA_SCHEMA_ARTIFACT_KIND_METADATA_KEY = "omegaSchemaArtifactKind";

/**
 * The kinds of portable artifact that carry a schema version. `OMEGA_SCHEMA_ARTIFACTS` has one
 * definition per kind.
 */
export type OmegaSchemaArtifactKind =
  | "agent_spec"
  | "agent_interaction_protocol"
  | "framework_bundle"
  | "workflow"
  | "eval_suite"
  | "workflow_eval_suite"
  | "simulation_scenario"
  | "app_proof_bundle"
  | "proof_receipt"
  | "runtime_adapter"
  | "wire_contract"
  | "transport_binding"
  | "encoding_codec"
  | "portable_trace_replay"
  | "code_worker_patch_release_gate"
  | "regression_pack"
  | "release_record";

/**
 * How settled an artifact's format is. A migration of a `stable` artifact from an older version is
 * rated low risk; any other stability, medium.
 */
export type OmegaSchemaStability = "stable" | "evolving" | "experimental";
/**
 * A plan's verdict: `current` (same version), `migration_required` (older), `review_required` (missing
 * or unparseable version), or `blocked` (newer than this runtime).
 */
export type OmegaSchemaMigrationStatus = "current" | "migration_required" | "review_required" | "blocked";
/**
 * The risk a plan assigns: `none` when current, `low` or `medium` for a migration, `high` when blocked.
 */
export type OmegaSchemaMigrationRisk = "none" | "low" | "medium" | "high";
/**
 * How an artifact's version compares with the target: `same`, `older`, `newer`, `missing` (none
 * declared), or `unknown` (not a date or semver, or the two use different formats).
 */
export type OmegaSchemaVersionComparison = "same" | "older" | "newer" | "missing" | "unknown";
/** The state of one migration gate: `pass`, `required` (evidence still needed) or `blocked`. */
export type OmegaSchemaMigrationGateStatus = "pass" | "required" | "blocked";

/** One artifact kind's entry in `OMEGA_SCHEMA_ARTIFACTS`. */
export interface OmegaSchemaArtifactDefinition {
  /** The artifact kind. */
  readonly kind: OmegaSchemaArtifactKind;
  /** Human-readable name, such as `AgentSpec`. Plans use it in their messages. */
  readonly label: string;
  /** The version this runtime expects for the kind. */
  readonly currentVersion: string;
  /** How settled the format is. */
  readonly stability: OmegaSchemaStability;
  /**
   * Where the artifact declares its version, as a path such as `$.metadata.omegaSchemaVersion`.
   * Findings point here.
   */
  readonly metadataPath: string;
  /** Names of the functions or classes that parse or validate the kind. */
  readonly parserRefs: readonly string[];
  /** Gate ids a migration must satisfy before the artifact is promoted. */
  readonly requiredMigrationGates: readonly string[];
  /** Evidence names a rollback needs, such as the original artifact's fingerprint. */
  readonly rollbackEvidence: readonly string[];
  /** One sentence on what the artifact is. */
  readonly description: string;
}

/** One observation in a migration plan. */
export interface OmegaSchemaMigrationFinding {
  /** Stable finding id, such as `older_schema_version` or `artifact_newer_than_runtime`. */
  readonly id: string;
  /** `info` for an older version, `warning` for a missing or unknown one, `error` for a newer one. */
  readonly severity: "info" | "warning" | "error";
  /** What was found. */
  readonly message: string;
  /** The version field's path in the artifact. */
  readonly path?: string;
  /** Extra JSON context. */
  readonly metadata?: JsonObject;
}

/** A gate a migration must pass, with the evidence known so far. */
export interface OmegaSchemaMigrationGate {
  /**
   * Gate id, from the artifact definition's `requiredMigrationGates` (or `runtime_upgrade` for a
   * blocked plan).
   */
  readonly id: string;
  /** The gate's state when the plan was made. */
  readonly status: OmegaSchemaMigrationGateStatus;
  /** Why the gate applies. */
  readonly reason: string;
  /** The plan's evidence references, copied onto each gate. */
  readonly evidenceRefs: readonly string[];
}

/** The kinds of step a plan recommends. */
export type OmegaSchemaMigrationActionKind =
  | "keep_current"
  | "stamp_version_metadata"
  | "preserve_original"
  | "run_schema_parser"
  | "run_conformance_fixture"
  | "capture_regression_fixture"
  | "queue_manual_review"
  | "upgrade_runtime"
  | "attach_release_evidence";

/** One recommended step in a migration plan. */
export interface OmegaSchemaMigrationAction {
  /** The kind of step. */
  readonly kind: OmegaSchemaMigrationActionKind;
  /** Short title of the step. */
  readonly label: string;
  /** Why the step is needed. */
  readonly reason: string;
}

/** Whether a migration needs a rollback path, and what evidence that path needs. */
export interface OmegaSchemaMigrationRollbackPlan {
  /** False only for a `current` plan. */
  readonly required: boolean;
  /** The definition's `rollbackEvidence` when a rollback is required; empty otherwise. */
  readonly evidence: readonly string[];
  /** Why a rollback path is or is not needed. */
  readonly reason: string;
}

/**
 * The result of `planOmegaSchemaMigration`: the version comparison, a verdict, the gates and actions it
 * implies, and a rollback plan.
 */
export interface OmegaSchemaMigrationPlan {
  /**
   * Deterministic id: `schema_migration_<kind>_<source>_to_<target>`, with the versions reduced to
   * lowercase letters, digits and underscores.
   */
  readonly id: string;
  /** The artifact kind planned for. */
  readonly artifactKind: OmegaSchemaArtifactKind;
  /** The kind's label. */
  readonly artifactLabel: string;
  /** The artifact's declared version. Absent when it declared none. */
  readonly sourceVersion?: string;
  /** The version to migrate to. */
  readonly targetVersion: string;
  /** How the source version compares with the target. */
  readonly comparison: OmegaSchemaVersionComparison;
  /** The verdict. */
  readonly status: OmegaSchemaMigrationStatus;
  /** The risk rating. */
  readonly risk: OmegaSchemaMigrationRisk;
  /** What was observed. Empty for a `current` plan. */
  readonly findings: readonly OmegaSchemaMigrationFinding[];
  /**
   * Gates to pass. Empty for a `current` plan; one blocked `runtime_upgrade` gate for a `blocked` plan;
   * otherwise one `required` gate per `requiredMigrationGates` entry.
   */
  readonly requiredGates: readonly OmegaSchemaMigrationGate[];
  /** Recommended steps, in order. */
  readonly actions: readonly OmegaSchemaMigrationAction[];
  /** The rollback plan. */
  readonly rollback: OmegaSchemaMigrationRollbackPlan;
  /** Evidence references passed in the options. */
  readonly evidenceRefs: readonly string[];
  /** ISO-8601 time the plan was made. */
  readonly createdAt: string;
  /** One-sentence summary. */
  readonly summary: string;
}

/** Options for `planOmegaSchemaMigration`. */
export interface OmegaSchemaMigrationPlanOptions {
  /** The artifact kind. An unknown kind makes `planOmegaSchemaMigration` throw. */
  readonly artifactKind: OmegaSchemaArtifactKind;
  /**
   * The artifact itself. When `sourceVersion` is absent, the version is read from it with
   * `readOmegaSchemaVersion`.
   */
  readonly document?: unknown;
  /** The artifact's version, overriding what `document` declares. */
  readonly sourceVersion?: string;
  /** The version to migrate to. Defaults to the kind's `currentVersion`. */
  readonly targetVersion?: string;
  /** Evidence references to carry on the plan and its gates. */
  readonly evidenceRefs?: readonly string[];
  /** Timestamp for the plan. Defaults to now. */
  readonly createdAt?: string;
}

/** Evidence offered to `evaluateOmegaSchemaMigrationReadiness`. */
export interface OmegaSchemaMigrationEvidence {
  /** Gate ids that have passed. Each required gate must appear here for the plan to be ready. */
  readonly approvedGateIds?: readonly string[];
  /** More evidence references, added to the plan's. */
  readonly evidenceRefs?: readonly string[];
  /** Who approved the gates. It appears in the readiness message. */
  readonly approvedBy?: string;
}

/** Whether a migration plan's gates are satisfied. */
export interface OmegaSchemaMigrationReadiness {
  /**
   * `ready` when the plan is current or every required gate is approved; `review_required` when gates
   * are missing; `blocked` for a blocked plan, whatever the evidence.
   */
  readonly status: "ready" | "review_required" | "blocked";
  /** Required gates not yet approved (every gate, for a blocked plan). */
  readonly missingGateIds: readonly string[];
  /** The plan's evidence references followed by the ones offered. */
  readonly evidenceRefs: readonly string[];
  /** One-sentence explanation. */
  readonly message: string;
}

/** A schema version split into comparable parts by `parseOmegaSchemaVersion`. */
export interface OmegaSchemaVersionParts {
  /** The version string as given. */
  readonly raw: string;
  /**
   * `date` for `YYYY-MM-DD`, `semver` for `MAJOR.MINOR.PATCH` (a pre-release or build suffix is
   * ignored), `unknown` otherwise.
   */
  readonly kind: "date" | "semver" | "unknown";
  /** Year for a date version; major for semver; 0 when unknown. */
  readonly major: number;
  /** Month for a date version; minor for semver; 0 when unknown. */
  readonly minor: number;
  /** Day for a date version; patch for semver; 0 when unknown. */
  readonly patch: number;
  /** A number that orders versions of the same kind. `NaN` when unknown. */
  readonly ordinal: number;
}

/**
 * Definitions of every versioned artifact kind: label, current version, stability, where the version is
 * declared, parsers, required migration gates and rollback evidence.
 */
export const OMEGA_SCHEMA_ARTIFACTS: readonly OmegaSchemaArtifactDefinition[] = [
  {
    kind: "agent_spec",
    label: "AgentSpec",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "stable",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["parseAgentSpec", "validateAgentSpec"],
    requiredMigrationGates: ["schema_parser", "framework_conformance", "regression_replay", "release_binding"],
    rollbackEvidence: ["original_spec_fingerprint", "previous_release_ref"],
    description: "Portable agent contract shared by SDKs, Builder, CLI, server, and workers."
  },
  {
    kind: "agent_interaction_protocol",
    label: "Agent Interaction Protocol",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["parseAgentInteractionProtocolDocument", "validateAgentInteractionProtocolDocument"],
    requiredMigrationGates: ["schema_parser", "protocol_trace_replay", "communication_eval", "release_binding"],
    rollbackEvidence: ["original_protocol_fingerprint", "trace_replay_ref"],
    description: "Typed native peer communication, commitments, context leases, deliberation, and decisions."
  },
  {
    kind: "framework_bundle",
    label: "Framework Bundle",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.manifest.metadata.omegaSchemaVersion",
    parserRefs: ["checkFrameworkBundleFiles", "checkFrameworkBundleDirectory"],
    requiredMigrationGates: ["bundle_manifest_check", "generated_fixture_replay", "release_binding"],
    rollbackEvidence: ["bundle_manifest_fingerprint", "source_tree_ref"],
    description: "Portable app bundle emitted by framework SDKs for conformance and release gates."
  },
  {
    kind: "workflow",
    label: "AgentWorkflow",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["validateAgentWorkflow", "AgentWorkflowRunner"],
    requiredMigrationGates: ["workflow_validation", "workflow_eval_replay", "communication_eval", "rollback_checkpoint"],
    rollbackEvidence: ["workflow_fingerprint", "checkpoint_ref"],
    description: "Portable workflow graph for single-agent, multi-agent, approval, and tool execution."
  },
  {
    kind: "eval_suite",
    label: "EvalSuite",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "stable",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["EvalRunner", "EvalRegistry"],
    requiredMigrationGates: ["suite_parser", "case_fixture_replay", "baseline_scorecard"],
    rollbackEvidence: ["suite_fingerprint", "baseline_run_ref"],
    description: "Agent eval suite used for local tests, release gates, and learning capture."
  },
  {
    kind: "workflow_eval_suite",
    label: "WorkflowEvalSuite",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["WorkflowEvalRunner", "EvalRegistry"],
    requiredMigrationGates: ["suite_parser", "workflow_trace_replay", "communication_eval", "baseline_scorecard"],
    rollbackEvidence: ["suite_fingerprint", "baseline_workflow_run_ref"],
    description: "Team/workflow eval suite for routing, handoffs, communication, approvals, and outcome gates."
  },
  {
    kind: "simulation_scenario",
    label: "SimulationScenario",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["SimulationRunner", "EvalRegistry"],
    requiredMigrationGates: ["scenario_parser", "turn_fixture_replay", "learning_capture_review"],
    rollbackEvidence: ["scenario_fingerprint", "simulation_run_ref"],
    description: "Scripted rehearsal scenario for agent or team behavior before autonomy expands."
  },
  {
    kind: "app_proof_bundle",
    label: "AppProofBundle",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["EvalRegistry", "compareAppProofBundles"],
    requiredMigrationGates: ["proof_parser", "proof_delta_check", "drift_alert_review", "release_binding"],
    rollbackEvidence: ["proof_fingerprint", "promoted_baseline_ref"],
    description: "Durable proof evidence connecting evals, simulations, release records, and drift monitoring."
  },
  {
    kind: "proof_receipt",
    label: "ProofReceipt",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["parseOmegaProofReceipt", "parseOmegaVisualProofReceipt", "summarizeOmegaProofReceiptStatus"],
    requiredMigrationGates: ["receipt_parser", "artifact_existence_check", "release_binding", "visual_regression_review"],
    rollbackEvidence: ["receipt_fingerprint", "previous_proof_receipt_ref"],
    description: "Portable command, visual, and agent-review proof receipt used by Builder, CLI status, release automation, and reviewer agents."
  },
  {
    kind: "runtime_adapter",
    label: "RuntimeAdapterBridge",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["parseOmegaRuntimeAdapterDocument", "validateOmegaRuntimeAdapterDocument", "FileOmegaRuntimeAdapterRegistry"],
    requiredMigrationGates: ["schema_parser", "adapter_readiness_replay", "credential_redaction_review", "release_binding"],
    rollbackEvidence: ["adapter_manifest_fingerprint", "previous_lifecycle_receipt_ref"],
    description: "Neutral external-runtime manifests, readiness, lifecycle, invocation, callback, and registry records."
  },
  {
    kind: "wire_contract",
    label: "OmegaWireContract",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "experimental",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["createOmegaWireContract", "negotiateOmegaPortableInteraction"],
    requiredMigrationGates: ["schema_parser", "portable_handshake", "cross_transport_conformance", "release_binding"],
    rollbackEvidence: ["wire_contract_fingerprint", "previous_wire_contract_ref"],
    description: "Portable primitive contract that binds agent messages, tasks, realtime turns, tool calls, traces, and proof receipts across transports."
  },
  {
    kind: "transport_binding",
    label: "OmegaTransportBinding",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "experimental",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: [
      "createOmegaTransportBinding",
      "createOmegaTransportBindingFromRealtimeDescriptor",
      "createOmegaTransportBindingFromRoboticsDescriptor",
      "createOmegaTransportBindingFromRuntimeAdapterManifest",
      "negotiateOmegaPortableInteraction"
    ],
    requiredMigrationGates: ["schema_parser", "portable_handshake", "capability_review", "release_binding"],
    rollbackEvidence: ["transport_binding_fingerprint", "previous_transport_binding_ref"],
    description: "Transport-family binding for discrete invocation, continuous duplex, event stream, and message-bus adapters."
  },
  {
    kind: "encoding_codec",
    label: "OmegaEncodingCodec",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "experimental",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["createOmegaEncodingCodecDescriptor", "encodeOmegaPortablePayload", "decodeOmegaPortablePayload", "createOmegaPortableConformanceMatrix"],
    requiredMigrationGates: ["schema_parser", "canonical_encoding_fixture", "fingerprint_equivalence", "release_binding"],
    rollbackEvidence: ["encoding_codec_fingerprint", "previous_encoding_codec_ref"],
    description: "Canonical encoding descriptor used to prove byte-equivalent portable artifacts across SDKs and transports."
  },
  {
    kind: "portable_trace_replay",
    label: "OmegaPortableTraceReplay",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "experimental",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["runOmegaPortableTraceReplay", "createOmegaPortableTraceEqualityProofReceipt"],
    requiredMigrationGates: ["schema_parser", "portable_handshake", "cross_transport_trace_equality", "release_binding"],
    rollbackEvidence: ["portable_trace_replay_fingerprint", "previous_trace_replay_ref"],
    description: "Executable portable replay artifact that proves equivalent agent traces and proof receipts across transport families."
  },
  {
    kind: "code_worker_patch_release_gate",
    label: "OmegaCodeWorkerPatchReleaseGate",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["parseOmegaCodeWorkerPatchReleaseGate", "openCodeWorkerPatchReleaseGate"],
    requiredMigrationGates: ["schema_parser", "patch_policy_eval", "review_receipt", "merge_reconciliation", "release_binding"],
    rollbackEvidence: ["gate_fingerprint", "patch_ref", "review_receipt_ref", "merge_receipt_ref"],
    description: "Typed lifecycle gate for captured code-worker patches moving through review, merge, rest-cycle consolidation, and release promotion."
  },
  {
    kind: "regression_pack",
    label: "RegressionPack",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "evolving",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["RegressionPackStore", "runRegressionPack"],
    requiredMigrationGates: ["pack_parser", "fixture_replay", "privacy_review", "baseline_scorecard"],
    rollbackEvidence: ["pack_fingerprint", "source_trace_ref"],
    description: "Reviewed trace-captured replay pack for release gates, optimization, and learning loops."
  },
  {
    kind: "release_record",
    label: "ReleaseRecord",
    currentVersion: OMEGA_SCHEMA_VERSION,
    stability: "stable",
    metadataPath: "$.metadata.omegaSchemaVersion",
    parserRefs: ["AgentReleaseStore", "evaluateAgentReleasePolicy"],
    requiredMigrationGates: ["release_policy_check", "scorecard_compare", "rollback_plan", "operator_review"],
    rollbackEvidence: ["release_id", "rollback_ref"],
    description: "Release evidence record binding prompts, contracts, proofs, deployment health, and rollback."
  }
];

/**
 * @returns `OMEGA_SCHEMA_ARTIFACTS`.
 */
export function listOmegaSchemaArtifacts(): readonly OmegaSchemaArtifactDefinition[] {
  return OMEGA_SCHEMA_ARTIFACTS;
}

/**
 * Looks up one artifact kind's definition.
 *
 * @param kind - The artifact kind.
 * @returns Its entry in `OMEGA_SCHEMA_ARTIFACTS`.
 * @throws Error - "Unsupported Omega schema artifact kind: <kind>" for a kind not in the list.
 */
export function getOmegaSchemaArtifactDefinition(kind: OmegaSchemaArtifactKind): OmegaSchemaArtifactDefinition {
  const definition = OMEGA_SCHEMA_ARTIFACTS.find((item) => item.kind === kind);
  if (definition === undefined) {
    throw new Error(`Unsupported Omega schema artifact kind: ${kind}`);
  }
  return definition;
}

/**
 * Splits a version string into comparable parts. `YYYY-MM-DD` (month 1-12, day 1-31) is a date version;
 * `MAJOR.MINOR.PATCH` with an optional `-` or `+` suffix is semver; anything else is `unknown`. Never
 * throws.
 *
 * @param version - The version string.
 * @returns The parts.
 */
export function parseOmegaSchemaVersion(version: string): OmegaSchemaVersionParts {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(version);
  if (date !== null) {
    const year = Number(date[1]);
    const month = Number(date[2]);
    const day = Number(date[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return {
        raw: version,
        kind: "date",
        major: year,
        minor: month,
        patch: day,
        ordinal: year * 10000 + month * 100 + day
      };
    }
  }

  const semver = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  if (semver !== null) {
    const major = Number(semver[1]);
    const minor = Number(semver[2]);
    const patch = Number(semver[3]);
    return {
      raw: version,
      kind: "semver",
      major,
      minor,
      patch,
      ordinal: major * 1_000_000 + minor * 1_000 + patch
    };
  }

  return {
    raw: version,
    kind: "unknown",
    major: 0,
    minor: 0,
    patch: 0,
    ordinal: Number.NaN
  };
}

/**
 * Orders two schema versions.
 *
 * @param left - A version string.
 * @param right - A version string.
 * @returns -1, 0 or 1 as `left` is older than, equal to or newer than `right`; `undefined` when either
 * is unknown or one is a date and the other semver.
 */
export function compareOmegaSchemaVersions(left: string, right: string): -1 | 0 | 1 | undefined {
  const leftParts = parseOmegaSchemaVersion(left);
  const rightParts = parseOmegaSchemaVersion(right);
  if (leftParts.kind === "unknown" || rightParts.kind === "unknown" || leftParts.kind !== rightParts.kind) {
    return undefined;
  }
  if (leftParts.ordinal === rightParts.ordinal) {
    return 0;
  }
  return leftParts.ordinal < rightParts.ordinal ? -1 : 1;
}

/**
 * Reads the schema version an artifact declares. Looked up in order: top-level `omegaSchemaVersion`,
 * `schemaVersion`, `$schemaVersion`, then `metadata.omegaSchemaVersion` and `metadata.schemaVersion`.
 * Empty strings are ignored.
 *
 * @param document - Any value.
 * @returns The version, or `undefined` when the value is not an object or declares none.
 */
export function readOmegaSchemaVersion(document: unknown): string | undefined {
  if (!isJsonObject(document)) {
    return undefined;
  }
  const direct =
    stringField(document, OMEGA_SCHEMA_VERSION_METADATA_KEY) ??
    stringField(document, "schemaVersion") ??
    stringField(document, "$schemaVersion");
  if (direct !== undefined) {
    return direct;
  }
  const metadata = isJsonObject(document.metadata) ? document.metadata : undefined;
  return metadata === undefined
    ? undefined
    : stringField(metadata, OMEGA_SCHEMA_VERSION_METADATA_KEY) ?? stringField(metadata, "schemaVersion");
}

/**
 * Reads the artifact kind an artifact declares in `omegaSchemaArtifactKind`, at the top level or under
 * `metadata`.
 *
 * @param document - Any value.
 * @returns The kind, or `undefined` when none is declared or the value is not a known kind.
 */
export function readOmegaSchemaArtifactKind(document: unknown): OmegaSchemaArtifactKind | undefined {
  if (!isJsonObject(document)) {
    return undefined;
  }
  const value =
    stringField(document, OMEGA_SCHEMA_ARTIFACT_KIND_METADATA_KEY) ??
    (isJsonObject(document.metadata) ? stringField(document.metadata, OMEGA_SCHEMA_ARTIFACT_KIND_METADATA_KEY) : undefined);
  if (value === undefined) {
    return undefined;
  }
  return isOmegaSchemaArtifactKind(value) ? value : undefined;
}

/**
 * Returns a copy of a document with its schema version (and, optionally, its artifact kind) written
 * into `metadata`. Existing metadata keys are kept. The input is not modified.
 *
 * @param document - A JSON object.
 * @param options - `version` (default `OMEGA_SCHEMA_VERSION`) and an optional `artifactKind`.
 * @returns The stamped copy.
 */
export function stampOmegaSchemaVersion<T extends JsonObject>(
  document: T,
  options: { readonly version?: string; readonly artifactKind?: OmegaSchemaArtifactKind } = {}
): T {
  const metadata = isJsonObject(document.metadata) ? document.metadata : {};
  const nextMetadata: JsonObject = {
    ...metadata,
    [OMEGA_SCHEMA_VERSION_METADATA_KEY]: options.version ?? OMEGA_SCHEMA_VERSION
  };
  if (options.artifactKind !== undefined) {
    nextMetadata[OMEGA_SCHEMA_ARTIFACT_KIND_METADATA_KEY] = options.artifactKind;
  }
  return {
    ...document,
    metadata: nextMetadata
  };
}

/**
 * Plans what loading an artifact at its declared version would take. It changes nothing.
 *
 * The verdict follows the version comparison: the same version is `current`; an older one is
 * `migration_required`; a missing or unparseable one is `review_required`; a newer one is `blocked`,
 * because an older runtime could silently drop fields it does not know.
 *
 * @param options - The artifact kind, and the artifact or its version.
 * @returns The plan.
 * @throws Error - When `artifactKind` is not a known kind.
 */
export function planOmegaSchemaMigration(options: OmegaSchemaMigrationPlanOptions): OmegaSchemaMigrationPlan {
  const definition = getOmegaSchemaArtifactDefinition(options.artifactKind);
  const targetVersion = options.targetVersion ?? definition.currentVersion;
  const sourceVersion = options.sourceVersion ?? readOmegaSchemaVersion(options.document);
  const evidenceRefs = [...(options.evidenceRefs ?? [])];
  const comparison = classifyVersion(sourceVersion, targetVersion);
  const createdAt = options.createdAt ?? new Date().toISOString();

  const base = {
    id: schemaMigrationPlanId(options.artifactKind, sourceVersion, targetVersion),
    artifactKind: options.artifactKind,
    artifactLabel: definition.label,
    targetVersion,
    evidenceRefs,
    createdAt
  };

  if (comparison === "same") {
    return {
      ...base,
      ...(sourceVersion !== undefined ? { sourceVersion } : {}),
      comparison,
      status: "current",
      risk: "none",
      findings: [],
      requiredGates: [],
      actions: [
        {
          kind: "keep_current",
          label: "Keep current artifact",
          reason: `${definition.label} already declares schema version ${targetVersion}.`
        }
      ],
      rollback: {
        required: false,
        evidence: [],
        reason: "No schema migration is required."
      },
      summary: `${definition.label} is current at Omega schema version ${targetVersion}.`
    };
  }

  if (comparison === "newer") {
    return {
      ...base,
      ...(sourceVersion !== undefined ? { sourceVersion } : {}),
      comparison,
      status: "blocked",
      risk: "high",
      findings: [
        {
          id: "artifact_newer_than_runtime",
          severity: "error",
          message: `${definition.label} declares schema version ${sourceVersion}, which is newer than runtime version ${targetVersion}.`,
          path: definition.metadataPath
        }
      ],
      requiredGates: [
        gate("runtime_upgrade", "blocked", "Upgrade the runtime or use a compatible parser before loading this artifact.", evidenceRefs)
      ],
      actions: [
        {
          kind: "upgrade_runtime",
          label: "Upgrade runtime before loading",
          reason: "Loading a newer schema with an older runtime could silently drop policy, memory, communication, or release evidence."
        },
        {
          kind: "preserve_original",
          label: "Preserve original artifact",
          reason: "Keep the source artifact unchanged until a compatible runtime can parse it."
        }
      ],
      rollback: {
        required: true,
        evidence: definition.rollbackEvidence,
        reason: "The artifact must not be migrated by this runtime; preserve the previous compatible artifact."
      },
      summary: `${definition.label} is blocked because its schema version is newer than this runtime.`
    };
  }

  if (comparison === "missing") {
    return {
      ...base,
      comparison,
      status: "review_required",
      risk: "medium",
      findings: [
        {
          id: "missing_schema_version",
          severity: "warning",
          message: `${definition.label} does not declare ${definition.metadataPath}.`,
          path: definition.metadataPath
        }
      ],
      requiredGates: definition.requiredMigrationGates.map((id) =>
        gate(id, "required", "Unversioned artifacts need parser, replay, and rollback evidence before promotion.", evidenceRefs)
      ),
      actions: [
        {
          kind: "stamp_version_metadata",
          label: "Stamp schema metadata after review",
          reason: "Unversioned artifacts should be normalized into the current version only after parser and fixture evidence exists."
        },
        ...migrationActions(definition, "Unversioned artifact requires explicit review before promotion.")
      ],
      rollback: {
        required: true,
        evidence: definition.rollbackEvidence,
        reason: "Unversioned artifacts need a preserved original and rollback reference before migration."
      },
      summary: `${definition.label} is unversioned and needs migration review before it can be treated as ${targetVersion}.`
    };
  }

  if (comparison === "unknown") {
    return {
      ...base,
      ...(sourceVersion !== undefined ? { sourceVersion } : {}),
      comparison,
      status: "review_required",
      risk: "medium",
      findings: [
        {
          id: "unknown_schema_version_format",
          severity: "warning",
          message: `${definition.label} declares schema version ${sourceVersion ?? "unknown"}, which does not match Omega date or semver policy.`,
          path: definition.metadataPath
        }
      ],
      requiredGates: definition.requiredMigrationGates.map((id) =>
        gate(id, "required", "Unknown schema formats require manual compatibility review.", evidenceRefs)
      ),
      actions: migrationActions(definition, "Unknown schema format requires manual review before migration."),
      rollback: {
        required: true,
        evidence: definition.rollbackEvidence,
        reason: "Unknown schema versions need a preserved original and rollback reference before migration."
      },
      summary: `${definition.label} needs manual schema compatibility review.`
    };
  }

  return {
    ...base,
    ...(sourceVersion !== undefined ? { sourceVersion } : {}),
    comparison,
    status: "migration_required",
    risk: definition.stability === "stable" ? "low" : "medium",
    findings: [
      {
        id: "older_schema_version",
        severity: "info",
        message: `${definition.label} declares schema version ${sourceVersion}; current runtime schema version is ${targetVersion}.`,
        path: definition.metadataPath
      }
    ],
    requiredGates: definition.requiredMigrationGates.map((id) =>
      gate(id, "required", "Migration requires evidence before the artifact can be promoted or bound to a release.", evidenceRefs)
    ),
    actions: migrationActions(definition, "Older schema version requires evidence-backed migration."),
    rollback: {
      required: true,
      evidence: definition.rollbackEvidence,
      reason: "Schema migration must preserve a rollback path to the previous artifact."
    },
    summary: `${definition.label} requires schema migration from ${sourceVersion} to ${targetVersion}.`
  };
}

/**
 * Checks whether the evidence offered satisfies a plan's gates.
 *
 * @param plan - A plan from `planOmegaSchemaMigration`.
 * @param evidence - Approved gate ids and extra evidence references.
 * @returns The readiness: `ready`, `review_required` with the missing gate ids, or `blocked`.
 */
export function evaluateOmegaSchemaMigrationReadiness(
  plan: OmegaSchemaMigrationPlan,
  evidence: OmegaSchemaMigrationEvidence = {}
): OmegaSchemaMigrationReadiness {
  const evidenceRefs = [...plan.evidenceRefs, ...(evidence.evidenceRefs ?? [])];
  if (plan.status === "blocked") {
    return {
      status: "blocked",
      missingGateIds: plan.requiredGates.map((item) => item.id),
      evidenceRefs,
      message: plan.summary
    };
  }

  if (plan.status === "current") {
    return {
      status: "ready",
      missingGateIds: [],
      evidenceRefs,
      message: "No schema migration is required."
    };
  }

  const approvedGateIds = new Set(evidence.approvedGateIds ?? []);
  const missingGateIds = plan.requiredGates.filter((item) => !approvedGateIds.has(item.id)).map((item) => item.id);
  if (missingGateIds.length > 0) {
    return {
      status: "review_required",
      missingGateIds,
      evidenceRefs,
      message: `Schema migration still needs gate evidence: ${missingGateIds.join(", ")}.`
    };
  }

  return {
    status: "ready",
    missingGateIds: [],
    evidenceRefs,
    message: evidence.approvedBy === undefined
      ? "Schema migration gates are satisfied."
      : `Schema migration gates are satisfied by ${evidence.approvedBy}.`
  };
}

/**
 * Throws unless `evaluateOmegaSchemaMigrationReadiness` returns `ready`.
 *
 * @param plan - A plan from `planOmegaSchemaMigration`.
 * @param evidence - Approved gate ids and extra evidence references.
 * @throws Error - With the readiness message when the plan is not ready.
 */
export function assertOmegaSchemaMigrationReady(plan: OmegaSchemaMigrationPlan, evidence: OmegaSchemaMigrationEvidence = {}): void {
  const readiness = evaluateOmegaSchemaMigrationReadiness(plan, evidence);
  if (readiness.status !== "ready") {
    throw new Error(readiness.message);
  }
}

/**
 * Renders a plan as five lines of text: the verdict with the version change, the risk, the gates, the
 * rollback evidence and the summary.
 *
 * @param plan - A plan from `planOmegaSchemaMigration`.
 * @returns The text.
 */
export function formatOmegaSchemaMigrationPlan(plan: OmegaSchemaMigrationPlan): string {
  const gates = plan.requiredGates.length === 0
    ? "Gates: none"
    : `Gates: ${plan.requiredGates.map((item) => `${item.id}=${item.status}`).join(", ")}`;
  const source = plan.sourceVersion ?? "unversioned";
  return [
    `${plan.artifactLabel}: ${plan.status} (${source} -> ${plan.targetVersion})`,
    `Risk: ${plan.risk}`,
    gates,
    `Rollback: ${plan.rollback.required ? plan.rollback.evidence.join(", ") : "not required"}`,
    `Summary: ${plan.summary}`
  ].join("\n");
}

function classifyVersion(sourceVersion: string | undefined, targetVersion: string): OmegaSchemaVersionComparison {
  if (sourceVersion === undefined || sourceVersion.length === 0) {
    return "missing";
  }
  const comparison = compareOmegaSchemaVersions(sourceVersion, targetVersion);
  if (comparison === undefined) {
    return "unknown";
  }
  if (comparison === 0) {
    return "same";
  }
  return comparison < 0 ? "older" : "newer";
}

function migrationActions(definition: OmegaSchemaArtifactDefinition, reason: string): readonly OmegaSchemaMigrationAction[] {
  return [
    {
      kind: "preserve_original",
      label: "Preserve original artifact",
      reason: "Store the original bytes or fingerprint before any migration writes occur."
    },
    {
      kind: "run_schema_parser",
      label: "Run schema parser",
      reason: `Validate with ${definition.parserRefs.join(", ")}.`
    },
    {
      kind: "run_conformance_fixture",
      label: "Run conformance fixture",
      reason
    },
    {
      kind: "capture_regression_fixture",
      label: "Capture regression fixture",
      reason: "Keep replay evidence so behavior can be compared after migration."
    },
    {
      kind: "attach_release_evidence",
      label: "Attach release evidence",
      reason: "Release-bound artifacts must carry migration evidence into scorecards and rollback plans."
    }
  ];
}

function gate(id: string, status: OmegaSchemaMigrationGateStatus, reason: string, evidenceRefs: readonly string[]): OmegaSchemaMigrationGate {
  return {
    id,
    status,
    reason,
    evidenceRefs: [...evidenceRefs]
  };
}

function schemaMigrationPlanId(kind: OmegaSchemaArtifactKind, sourceVersion: string | undefined, targetVersion: string): string {
  return `schema_migration_${kind}_${sanitizeVersion(sourceVersion ?? "unversioned")}_to_${sanitizeVersion(targetVersion)}`;
}

function sanitizeVersion(version: string): string {
  return version.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "unknown";
}

function isOmegaSchemaArtifactKind(value: string): value is OmegaSchemaArtifactKind {
  return OMEGA_SCHEMA_ARTIFACTS.some((item) => item.kind === value);
}

function stringField(value: JsonObject, key: string): string | undefined {
  const item = value[key];
  return typeof item === "string" && item.length > 0 ? item : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

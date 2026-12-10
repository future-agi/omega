import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  DockerSandbox,
  getObservedExecutedSpecAcceptance,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  type DockerExecutableTrust,
  type ObservedDockerExecutedVerificationAttempt,
  type RunOutput
} from "@omega/core";
import {
  consumeTerminalBenchOfficialHarborRuntimeReference,
  TerminalBenchDockerExecSandbox
} from "@omega/bench";
import type { AgentRunner, AgentTaskResult } from "./contract.js";
import {
  createHarnessAgent,
  type CreateHarnessAgentOptions,
  type HarnessAgentHandle
} from "./create-harness-agent.js";
import { ALPHA_PARITY_PROFILE_ID } from "./profiles.js";
import {
  canonicalizeOmegaAgentCompositionJson,
  hashOmegaAgentCompositionJson,
  type OmegaAgentCompositionHash
} from "./parity.js";
import {
  createAlphaParityRuntimeComposition,
  type AlphaRuntimeCompositionReference
} from "./runtime-composition.js";

export const OMEGA_ALPHA_PARITY_RECEIPT_PROTOCOL =
  "omega-alpha-parity-receipt/v4" as const;
export const OMEGA_ALPHA_PARITY_EXECUTION_ATTESTATION_PROTOCOL =
  "omega-alpha-parity-execution-attestation/v2" as const;
export const OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL =
  "omega-alpha-parity-official-grader-handoff/v1" as const;
export const OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_AUTHORITY =
  "harbor_terminal_bench_official_grader" as const;
export const OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL =
  "omega-terminal-bench-official-harbor-runtime/v1" as const;
export const OMEGA_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL =
  "omega-alpha-parity-release-attempt/v1" as const;
export const OMEGA_ALPHA_PARITY_RELEASE_TASK_ID_ENV =
  "TUI_SIM_RELEASE_TASK_ID" as const;
export const OMEGA_ALPHA_PARITY_RELEASE_TASK_BINDING_ENV =
  "TUI_SIM_RELEASE_TASK_BINDING_SHA256" as const;

const IMAGE_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const CONTAINER_ID_PATTERN = /^[a-f0-9]{64}$/;
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;
const BIND_HASH_PATTERN = /^[a-f0-9]{64}$/;
const EXECUTED_VERIFIER_LABEL = "com.futureagi.omega.executed-verifier";
const EXECUTED_VERIFIER_ATTEMPT_LABEL = "com.futureagi.omega.executed-verifier-attempt";
const EXECUTED_VERIFIER_CONTAINER_LABEL = "com.futureagi.omega.executed-verifier-container";
const ALPHA_PARITY_RECEIPT_BRAND: unique symbol = Symbol("alphaParityReceipt");
const ALPHA_PARITY_EXECUTION_ATTESTATION_BRAND: unique symbol = Symbol("alphaParityExecutionAttestation");
const ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_BRAND: unique symbol =
  Symbol("alphaParityOfficialGraderHandoff");
const ALPHA_PARITY_RELEASE_ATTEMPT_BRAND: unique symbol = Symbol("alphaParityReleaseAttempt");
const issuedReceipts = new WeakSet<object>();
const issuedExecutionAttestations = new WeakSet<object>();
const issuedOfficialGraderHandoffs = new WeakSet<object>();
const issuedRunOutputs = new WeakSet<object>();
const IMMUTABLE_DOCKER_IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DOCKER_REPOSITORY_DIGEST = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const DOCKER_CONTAINER_LEASE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const RELEASE_NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TERMINAL_BENCH_MODEL_SANDBOX_DOCKERFILE_LABEL =
  "org.opencontainers.image.omega.model-sandbox.dockerfile-sha256";
const TERMINAL_BENCH_MODEL_SANDBOX_PLATFORM_LABEL =
  "org.opencontainers.image.omega.model-sandbox.platform";
const TERMINAL_BENCH_MODEL_SANDBOX_PLATFORM = "linux/amd64";
const SMOKE_ALPHA_VERIFIER_IMAGE =
  "python:3.11-slim@sha256:e031123e3d85762b141ad1cbc56452ba69c6e722ebf2f042cc0dc86c47c0d8b3";

/** Evidence emitted by core after an executed-spec verifier actually accepted the task contract. */
export interface AlphaParityVerificationRequirementEvidence {
  readonly requirement: string;
  readonly status: "verified";
  readonly checkId?: string;
  readonly checkKind?: string;
}

/**
 * A live, runtime-issued alpha receipt. Its private symbol brand and issued-object registry make
 * it impossible for static composition, JSON, casts, or caller-declared booleans to validate as
 * one. JSON is archival only; it is never parsed back into this live capability.
 */
export interface AlphaParityReceipt {
  readonly protocol: typeof OMEGA_ALPHA_PARITY_RECEIPT_PROTOCOL;
  readonly receiptFingerprint: OmegaAgentCompositionHash;
  readonly release: AlphaParityReleaseAttemptReference;
  readonly composition: AlphaRuntimeCompositionReference;
  readonly run: {
    readonly runId: string;
    readonly taskId: string;
    /** Fresh at receipt-recorder construction, even when a benchmark reuses its task id. */
    readonly taskAttemptId: string;
    readonly startedAtMs: number;
    readonly endedAtMs: number;
    readonly outcome: "completed";
  };
  readonly verifier: {
    /** Fresh after the host has staged this exact isolated verifier attempt. */
    readonly attemptId: string;
    readonly isolation: {
      readonly implementationId: string;
      /** Docker's observed immutable OCI image ID, never caller configuration. */
      readonly imageId: string;
      readonly containerId: string;
      readonly attemptNonce: string;
      readonly containerNonce: string;
      readonly labels: Readonly<Record<string, string>>;
      /** Hash of the observed staged-workspace bind source, target, and read/write mode. */
      readonly workspaceBindHash: string;
    };
    readonly startedAtMs: number;
    readonly endedAtMs: number;
    readonly outcome: "verified";
    readonly result: {
      readonly status: "verified";
      readonly requirementEvidence: readonly AlphaParityVerificationRequirementEvidence[];
      readonly requirementEvidenceHash: OmegaAgentCompositionHash;
    };
    readonly operations: {
      readonly count: number;
      readonly commandCount: number;
      readonly failedCount: number;
    };
    readonly cleanup: {
      readonly identity: string;
      readonly completedAtMs: number;
      readonly outcome: "completed";
    };
  };
  readonly [ALPHA_PARITY_RECEIPT_BRAND]: true;
}

/**
 * Requirement evidence from an executed verifier attempt. Unlike v4 receipt evidence, this
 * retains core's honest `failed` and `unverified` outcomes and must never be read as a quality
 * claim. The official benchmark grader remains the quality authority for this path.
 */
export interface AlphaParityExecutionRequirementEvidence {
  readonly requirement: string;
  readonly status: "verified" | "failed" | "unverified";
  readonly checkId?: string;
  readonly checkKind?: string;
}

export type AlphaParityExecutionWithheldReason =
  | "no_public_requirement_evidence"
  | "no_verified_public_requirement_evidence"
  | "incomplete_public_requirement_evidence";

/**
 * A live, runtime-issued proof that a completed run reached an isolated, cleaned-up verifier
 * attempt, but did not have the all-verified public evidence required by v4. V2 can represent a
 * verifier contract that extracted no public requirement evidence; that state remains explicitly
 * unverified and requires an independently bound official grader. It is deliberately a sibling
 * protocol rather than a broader interpretation of `AlphaParityReceipt`.
 */
export interface AlphaParityExecutionAttestation {
  readonly protocol: typeof OMEGA_ALPHA_PARITY_EXECUTION_ATTESTATION_PROTOCOL;
  readonly executionFingerprint: OmegaAgentCompositionHash;
  readonly release: AlphaParityReleaseAttemptReference;
  readonly composition: AlphaRuntimeCompositionReference;
  readonly run: {
    readonly runId: string;
    readonly taskId: string;
    readonly taskAttemptId: string;
    readonly startedAtMs: number;
    readonly endedAtMs: number;
    readonly outcome: "completed";
  };
  readonly verifier: {
    readonly attemptId: string;
    readonly isolation: {
      readonly implementationId: string;
      readonly imageId: string;
      readonly containerId: string;
      readonly attemptNonce: string;
      readonly containerNonce: string;
      readonly labels: Readonly<Record<string, string>>;
      readonly workspaceBindHash: string;
    };
    readonly startedAtMs: number;
    readonly endedAtMs: number;
    readonly outcome: "completed";
    readonly result: {
      readonly status: "unverified";
      readonly withheldReason: AlphaParityExecutionWithheldReason;
      readonly requirementEvidence: readonly AlphaParityExecutionRequirementEvidence[];
      readonly requirementEvidenceHash: OmegaAgentCompositionHash;
    };
    readonly operations: {
      readonly count: number;
      readonly commandCount: number;
      readonly failedCount: number;
    };
    readonly cleanup: {
      readonly identity: string;
      readonly completedAtMs: number;
      readonly outcome: "completed";
    };
  };
  readonly [ALPHA_PARITY_EXECUTION_ATTESTATION_BRAND]: true;
}

/**
 * Immutable identity observed by the official Harbor runtime capability before the agent starts.
 * This record carries no grader result and is bound to one release task and one live container.
 */
export interface AlphaParityOfficialHarborRuntimeReference {
  readonly protocol: typeof OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL;
  readonly trialName: string;
  readonly taskId: string;
  readonly taskBindingSha256: string;
  readonly containerId: string;
  readonly containerName: string;
  readonly imageId: string;
  readonly composeProject: string;
  readonly composeService: "main";
  readonly networkMode: string;
  readonly dockerExecutableSha256: string;
  readonly runtimeBindingSha256: string;
}

/**
 * A process-owned pre-grade handoff. It proves only that the exact alpha run completed in the
 * bound official Harbor task runtime and deferred to the named grader. It is not a receipt,
 * execution attestation, or benchmark-quality result.
 */
export interface AlphaParityOfficialGraderHandoff {
  readonly protocol: typeof OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL;
  readonly handoffFingerprint: OmegaAgentCompositionHash;
  readonly release: AlphaParityReleaseAttemptReference;
  readonly composition: AlphaRuntimeCompositionReference;
  readonly run: {
    readonly runId: string;
    readonly taskId: string;
    readonly taskAttemptId: string;
    readonly startedAtMs: number;
    readonly endedAtMs: number;
    readonly outcome: "completed";
  };
  readonly deferral: {
    readonly status: "deferred_to_official_grader";
    readonly authority: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY;
    readonly executedVerificationStatus: "not-run";
    readonly capability: "isolated_source_dependencies";
  };
  readonly officialGrader: {
    readonly authority: typeof OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_AUTHORITY;
    readonly status: "pending";
    readonly runtime: AlphaParityOfficialHarborRuntimeReference;
  };
  readonly [ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_BRAND]: true;
}

export type AlphaParityReceiptValidationCode =
  | "invalid_receipt"
  | "not_runtime_issued";

export class AlphaParityReceiptValidationError extends Error {
  readonly code: AlphaParityReceiptValidationCode;

  constructor(code: AlphaParityReceiptValidationCode, message: string) {
    super(message);
    this.name = "AlphaParityReceiptValidationError";
    this.code = code;
  }
}

interface VerifiedResult {
  readonly requirementEvidence: readonly AlphaParityVerificationRequirementEvidence[];
  readonly requirementEvidenceHash: OmegaAgentCompositionHash;
}

interface UnverifiedExecutionResult {
  readonly withheldReason: AlphaParityExecutionWithheldReason;
  readonly requirementEvidence: readonly AlphaParityExecutionRequirementEvidence[];
  readonly requirementEvidenceHash: OmegaAgentCompositionHash;
}

interface ValidatedObservedIsolation {
  readonly implementationId: string;
  readonly imageId: string;
  readonly containerId: string;
  readonly attemptNonce: string;
  readonly containerNonce: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly workspaceBindHash: string;
  readonly cleanupIdentity: string;
  readonly cleanupCompletedAtMs: number;
}

export type AlphaParityReleaseTarget = "terminal-bench-v2" | "smoke";

export interface AlphaParityReleaseAttemptReference {
  readonly protocol: typeof OMEGA_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL;
  readonly target: AlphaParityReleaseTarget;
  readonly attemptId: string;
  /** Canonical benchmark task selected by the release parent, never a generic runner id. */
  readonly taskId: string;
  /** Digest of the canonical task id, source bytes, and material fingerprint. */
  readonly taskBindingSha256: string;
}

/** Single-use, process-local capability shared by one release harness and one observation ledger. */
export interface AlphaParityReleaseAttempt {
  readonly [ALPHA_PARITY_RELEASE_ATTEMPT_BRAND]: true;
}

interface AlphaParityReleaseAttemptState {
  readonly reference: AlphaParityReleaseAttemptReference;
  readonly taskAttemptId: string;
  agentClaimed: boolean;
  observationClaimed: boolean;
  receipt?: AlphaParityReceipt;
  attestation?: AlphaParityExecutionAttestation;
  officialGraderHandoff?: AlphaParityOfficialGraderHandoff;
}

const releaseAttemptStates = new WeakMap<object, AlphaParityReleaseAttemptState>();

export function createAlphaParityReleaseAttempt(
  releaseTarget: AlphaParityReleaseTarget
): AlphaParityReleaseAttempt {
  if (releaseTarget !== "terminal-bench-v2" && releaseTarget !== "smoke") {
    throw new Error("unsupported alpha parity release target");
  }
  const taskBinding = alphaParityReleaseTaskBinding(releaseTarget, process.env);
  const attempt = Object.freeze({
    [ALPHA_PARITY_RELEASE_ATTEMPT_BRAND]: true as const
  }) as AlphaParityReleaseAttempt;
  releaseAttemptStates.set(attempt, {
    reference: Object.freeze({
      protocol: OMEGA_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL,
      target: releaseTarget,
      attemptId: `alpha-release-attempt:${randomUUID()}`,
      taskId: taskBinding.taskId,
      taskBindingSha256: taskBinding.taskBindingSha256
    }),
    taskAttemptId: `alpha-task-attempt:${randomUUID()}`,
    agentClaimed: false,
    observationClaimed: false
  });
  return attempt;
}

function alphaParityReleaseTaskBinding(
  releaseTarget: AlphaParityReleaseTarget,
  env: NodeJS.ProcessEnv
): { readonly taskId: string; readonly taskBindingSha256: string } {
  if (releaseTarget === "smoke") {
    const taskId = "executed-cat";
    return Object.freeze({
      taskId,
      taskBindingSha256: createHash("sha256").update(canonicalizeOmegaAgentCompositionJson({
        protocol: "omega-alpha-parity-smoke-task-binding/v1",
        taskId,
        goal: "Run `cat` with input `unchanged`; it must output `unchanged`."
      })).digest("hex")
    });
  }
  const taskId = String(env[OMEGA_ALPHA_PARITY_RELEASE_TASK_ID_ENV] ?? "").trim();
  const taskBindingSha256 = String(
    env[OMEGA_ALPHA_PARITY_RELEASE_TASK_BINDING_ENV] ?? ""
  ).trim();
  if (!isResourceId(taskId) || !SHA256_HEX.test(taskBindingSha256)) {
    throw new Error("Terminal-Bench alpha parity requires a canonical task binding from the release parent");
  }
  return Object.freeze({ taskId, taskBindingSha256 });
}

export function claimAlphaParityReleaseAttempt(
  attempt: AlphaParityReleaseAttempt,
  role: "agent" | "observation"
): AlphaParityReleaseAttemptReference {
  const state = releaseAttemptState(attempt);
  const key = role === "agent" ? "agentClaimed" : "observationClaimed";
  if (state[key]) {
    throw new Error(`alpha parity release attempt already claimed by ${role}`);
  }
  state[key] = true;
  return state.reference;
}

export function assertAlphaParityReleaseAttemptReceipt(
  attempt: AlphaParityReleaseAttempt,
  receipt: AlphaParityReceipt
): AlphaParityReleaseAttemptReference {
  assertAlphaParityReceipt(receipt);
  const state = releaseAttemptState(attempt);
  if (
    !state.agentClaimed ||
    !state.observationClaimed ||
    state.receipt !== receipt ||
    receipt.release !== state.reference
  ) {
    throw new Error("alpha parity receipt is not bound to this release attempt");
  }
  return state.reference;
}

export function assertAlphaParityReleaseAttemptExecutionAttestation(
  attempt: AlphaParityReleaseAttempt,
  attestation: AlphaParityExecutionAttestation
): AlphaParityReleaseAttemptReference {
  assertAlphaParityExecutionAttestation(attestation);
  const state = releaseAttemptState(attempt);
  if (
    !state.agentClaimed ||
    !state.observationClaimed ||
    state.attestation !== attestation ||
    attestation.release !== state.reference
  ) {
    throw new Error("alpha parity execution attestation is not bound to this release attempt");
  }
  return state.reference;
}

export function assertAlphaParityReleaseAttemptOfficialGraderHandoff(
  attempt: AlphaParityReleaseAttempt,
  handoff: AlphaParityOfficialGraderHandoff
): AlphaParityReleaseAttemptReference {
  assertAlphaParityOfficialGraderHandoff(handoff);
  const state = releaseAttemptState(attempt);
  if (
    !state.agentClaimed ||
    !state.observationClaimed ||
    state.officialGraderHandoff !== handoff ||
    handoff.release !== state.reference
  ) {
    throw new Error("alpha parity official grader handoff is not bound to this release attempt");
  }
  return state.reference;
}

export type CreateAlphaParityReleaseAgentOptions = Omit<
  CreateHarnessAgentOptions,
  | "profile"
  | "sandboxFor"
  | "executedVerifierSandboxFor"
  | "executedVerificationIsolationPolicy"
  | "env"
> & {
  /** Single-use capability selecting the package-owned policy and binding downstream evidence. */
  readonly releaseAttempt: AlphaParityReleaseAttempt;
};

export interface AlphaParityReleaseAgentHandle extends HarnessAgentHandle {
  readonly alphaCompositionReference: AlphaRuntimeCompositionReference;
  readonly release: AlphaParityReleaseAttemptReference;
}

export interface AlphaParityReleaseRecorder {
  readonly alphaCompositionReference: AlphaRuntimeCompositionReference;
  readonly release: AlphaParityReleaseAttemptReference;
  /**
   * Legacy verified-only view. It returns `undefined` for a valid unverified execution
   * attestation; use `recordCompletedRunCompletion` when the caller needs the full outcome.
   */
  readonly recordCompletedRun: (output: RunOutput) => AlphaParityReceipt | undefined;
  /** Single-use issuance from the exact completed core RunOutput object. */
  readonly recordCompletedRunCompletion: (output: RunOutput) => AlphaParityReleaseCompletion;
  /** Stable, non-sensitive reason the most recent completion was withheld. */
  readonly getLastFailureCode: () => AlphaParityReceiptIssuanceFailureCode | undefined;
}

export interface AlphaParityOfficialGraderHandoffRecorder {
  readonly alphaCompositionReference: AlphaRuntimeCompositionReference;
  readonly release: AlphaParityReleaseAttemptReference;
  readonly officialHarborRuntime: AlphaParityOfficialHarborRuntimeReference;
  /** Single-use issuance from the exact completed core RunOutput object. */
  readonly recordCompletedRun: (output: RunOutput) => AlphaParityOfficialGraderHandoff | undefined;
  readonly getLastFailureCode:
    () => AlphaParityOfficialGraderHandoffIssuanceFailureCode | undefined;
}

export type AlphaParityOfficialGraderHandoffIssuanceFailureCode =
  | "release_attempt_unavailable"
  | "invalid_task_or_reused_output"
  | "empty_output"
  | "invalid_official_grader_deferral"
  | "run_timing_invalid"
  | "recorder_already_used";

export type AlphaParityReceiptIssuanceFailureCode =
  | "release_attempt_unavailable"
  | "invalid_task_or_reused_output"
  | "empty_output"
  | "missing_core_observation"
  | "observation_identity_mismatch"
  | "observation_timing_invalid"
  | "verifier_no_operations"
  | "requirement_evidence_unverified"
  | "verifier_isolation_invalid"
  | "verifier_image_mismatch"
  | "recorder_already_used";

export type AlphaParityReleaseCompletion =
  | {
      readonly kind: "verified";
      readonly receipt: AlphaParityReceipt;
    }
  | {
      readonly kind: "executed-unverified";
      readonly attestation: AlphaParityExecutionAttestation;
    }
  | {
      readonly kind: "withheld";
      readonly failureCode: AlphaParityReceiptIssuanceFailureCode;
    };

interface ResolvedAlphaReleaseDockerPolicy {
  readonly image: string;
  readonly dockerExecutable?: DockerExecutableTrust;
}

interface ResolvedAlphaReleaseTaskRuntime {
  readonly image: string;
  readonly containerId: string;
  readonly workspaceRoot: "/app";
  readonly dockerExecutable: DockerExecutableTrust;
}

type ResolvedAlphaReleaseCommandPolicy =
  | {
      readonly kind: "model-sandbox";
      readonly sandbox: ResolvedAlphaReleaseDockerPolicy;
    }
  | {
      readonly kind: "terminal-bench-task-runtime";
      readonly taskRuntime: ResolvedAlphaReleaseTaskRuntime;
    };

interface ResolvedAlphaReleasePolicies {
  /** Immutable, gate-attested image for the executed-spec verifier. */
  readonly verifier: ResolvedAlphaReleaseDockerPolicy;
  /** Command tools may attach to the persistent task lease. */
  readonly command: ResolvedAlphaReleaseCommandPolicy;
}

/**
 * The only public alpha receipt-producing entry point. Callers select a package-owned release
 * target, but cannot inject a verifier factory, receipt issuer, trace sink, verification identity, or
 * runtime profile. Receipt issuance remains lexical to this module and consumes only core-owned
 * evidence attached to the exact completed RunOutput object.
 */
export function createAlphaParityReleaseAgent(
  options: CreateAlphaParityReleaseAgentOptions
): AlphaParityReleaseAgentHandle {
  if ("env" in options) {
    throw new Error("alpha parity release authority cannot be supplied through caller environment");
  }
  const { releaseAttempt, ...baseOptions } = options;
  const session = createAlphaParityReleaseSession(releaseAttempt);
  const { release, command, verifier, composition } = session;
  const base = createHarnessAgent({
    ...baseOptions,
    profile: composition.profile,
    executedVerificationIsolationPolicy: "block",
    sandboxFor: (task, workdir) => {
      assertAlphaReleaseTaskSupported(release, task, workdir);
      return createAlphaReleaseCommandSandbox(command, workdir);
    },
    executedVerifierSandboxFor: (task, workdir) => {
      assertAlphaReleaseTaskSupported(release, task, workdir);
      return new DockerSandbox(alphaReleaseDockerSandboxPolicy(verifier, workdir));
    }
  });

  let runStarted = false;
  const runTask: AgentRunner = async (task): Promise<AgentTaskResult> => {
    if (runStarted) {
      return releasePreflightFailure(task.taskId, "alpha parity release attempt is single-use");
    }
    runStarted = true;
    const unsupported = alphaReleaseTaskSupportIssue(release, task, task.workdir);
    if (unsupported !== undefined) {
      return releasePreflightFailure(task.taskId, unsupported);
    }
    const result = await base.runTask(task);
    if (result.status !== "completed") return result;
    const output = result.transcriptRef;
    if (!isRunOutputCandidate(output)) {
      return releaseEvidenceFailure(result, "alpha release run returned no core RunOutput");
    }
    const completion = session.issue(output);
    if (completion.kind === "withheld") {
      return releaseEvidenceFailure(
        result,
        `alpha release run completed without acceptable executed verification evidence [${completion.failureCode}]`
      );
    }
    return completion.kind === "verified"
      ? Object.freeze({ ...result, alphaParityReceipt: completion.receipt })
      : Object.freeze({ ...result, alphaParityExecutionAttestation: completion.attestation });
  };

  return Object.freeze({
    runTask,
    profile: composition.profile,
    modelId: base.modelId,
    composition: composition.provenance,
    alphaCompositionReference: composition.reference,
    release
  });
}

/**
 * Bind the flagship TUI's exact alpha composition to the same receipt issuer used by the
 * package harness. The recorder does not accept a task id, Docker path, verifier, or environment;
 * all release identity comes from the clean host process and the single-use attempt capability.
 */
export function createAlphaParityReleaseRecorder(options: {
  readonly releaseAttempt: AlphaParityReleaseAttempt;
  readonly composition: AlphaRuntimeCompositionReference;
}): AlphaParityReleaseRecorder {
  const session = createAlphaParityReleaseSession(options.releaseAttempt);
  if (
    canonicalizeOmegaAgentCompositionJson(options.composition) !==
    canonicalizeOmegaAgentCompositionJson(session.composition.reference)
  ) {
    throw new Error("alpha parity release recorder requires the package-owned alpha composition");
  }
  let recorded = false;
  let lastFailureCode: AlphaParityReceiptIssuanceFailureCode | undefined;
  const recordCompletion = (output: RunOutput): AlphaParityReleaseCompletion => {
    if (recorded) {
      lastFailureCode = "recorder_already_used";
      return completionWithheld("recorder_already_used");
    }
    recorded = true;
    const completion = session.issue(output);
    lastFailureCode = completion.kind === "withheld" ? completion.failureCode : undefined;
    return completion;
  };
  return Object.freeze({
    alphaCompositionReference: session.composition.reference,
    release: session.release,
    recordCompletedRun: (output: RunOutput): AlphaParityReceipt | undefined => {
      const completion = recordCompletion(output);
      return completion.kind === "verified" ? completion.receipt : undefined;
    },
    recordCompletedRunCompletion: recordCompletion,
    getLastFailureCode: () => lastFailureCode
  });
}

/**
 * Create the strict pre-grade recorder for one official Harbor trial. The serializable reference
 * must be the exact process-local object issued and claimed by the host's live Harbor capability.
 * Its archive fields are validated here, while the bench capability registry supplies authority.
 */
export function createAlphaParityOfficialGraderHandoffRecorder(options: {
  readonly releaseAttempt: AlphaParityReleaseAttempt;
  readonly composition: AlphaRuntimeCompositionReference;
  readonly officialHarborRuntime: AlphaParityOfficialHarborRuntimeReference;
}): AlphaParityOfficialGraderHandoffRecorder {
  const releaseState = releaseAttemptState(options.releaseAttempt);
  if (
    releaseState.reference.target !== "terminal-bench-v2" ||
    releaseState.agentClaimed ||
    releaseState.receipt !== undefined ||
    releaseState.attestation !== undefined ||
    releaseState.officialGraderHandoff !== undefined
  ) {
    throw new Error("official grader handoff requires an unused Terminal-Bench release attempt");
  }
  const composition = cloneCompositionReference(options.composition);
  const expectedComposition = createAlphaParityRuntimeComposition().reference;
  if (
    canonicalizeOmegaAgentCompositionJson(composition) !==
    canonicalizeOmegaAgentCompositionJson(expectedComposition)
  ) {
    throw new Error("official grader handoff requires the package-owned alpha composition");
  }
  const inspectedOfficialHarborRuntime = cloneOfficialHarborRuntimeReference(
    options.officialHarborRuntime
  );
  if (
    inspectedOfficialHarborRuntime.taskId !== releaseState.reference.taskId ||
    inspectedOfficialHarborRuntime.taskBindingSha256 !== releaseState.reference.taskBindingSha256
  ) {
    throw new Error("official Harbor runtime belongs to another release task");
  }
  const liveOfficialHarborRuntime =
    consumeTerminalBenchOfficialHarborRuntimeReference(
      options.officialHarborRuntime,
      {
        taskId: releaseState.reference.taskId,
        taskBindingSha256: releaseState.reference.taskBindingSha256
      }
    );
  if (liveOfficialHarborRuntime !== options.officialHarborRuntime) {
    throw new Error("official Harbor runtime capability returned another runtime reference");
  }
  const officialHarborRuntime = cloneOfficialHarborRuntimeReference(
    liveOfficialHarborRuntime
  );
  const startedAtMs = Date.now();
  if (!isNonNegativeSafeInteger(startedAtMs)) {
    throw new Error("official grader handoff requires a valid process start timestamp");
  }
  const release = claimAlphaParityReleaseAttempt(options.releaseAttempt, "agent");

  let recorded = false;
  let lastFailureCode: AlphaParityOfficialGraderHandoffIssuanceFailureCode | undefined;
  const withhold = (
    code: AlphaParityOfficialGraderHandoffIssuanceFailureCode
  ): undefined => {
    lastFailureCode = code;
    return undefined;
  };

  return Object.freeze({
    alphaCompositionReference: composition,
    release,
    officialHarborRuntime,
    recordCompletedRun: (output: RunOutput): AlphaParityOfficialGraderHandoff | undefined => {
      if (recorded) return withhold("recorder_already_used");
      recorded = true;
      if (
        !releaseState.agentClaimed ||
        releaseState.receipt !== undefined ||
        releaseState.attestation !== undefined ||
        releaseState.officialGraderHandoff !== undefined
      ) {
        return withhold("release_attempt_unavailable");
      }
      if (
        output === null ||
        typeof output !== "object" ||
        !isResourceId(output.id) ||
        issuedRunOutputs.has(output)
      ) {
        return withhold("invalid_task_or_reused_output");
      }
      if (!hasNonEmptyRunOutput(output)) return withhold("empty_output");
      const deferral = exactOfficialGraderDeferral(output);
      if (deferral === undefined) return withhold("invalid_official_grader_deferral");
      const endedAtMs = Date.now();
      if (!isNonNegativeSafeInteger(endedAtMs) || endedAtMs < startedAtMs) {
        return withhold("run_timing_invalid");
      }

      const body = deepFreeze({
        protocol: OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL,
        release,
        composition,
        run: {
          runId: output.id,
          taskId: release.taskId,
          taskAttemptId: releaseState.taskAttemptId,
          startedAtMs,
          endedAtMs,
          outcome: "completed" as const
        },
        deferral,
        officialGrader: {
          authority: OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_AUTHORITY,
          status: "pending" as const,
          runtime: officialHarborRuntime
        }
      });
      const handoff = deepFreeze({
        ...body,
        handoffFingerprint: hashOmegaAgentCompositionJson(body),
        [ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_BRAND]: true as const
      }) as AlphaParityOfficialGraderHandoff;
      assertOfficialGraderHandoffStructure(handoff);
      issuedRunOutputs.add(output);
      issuedOfficialGraderHandoffs.add(handoff);
      releaseState.officialGraderHandoff = handoff;
      lastFailureCode = undefined;
      return handoff;
    },
    getLastFailureCode: () => lastFailureCode
  });
}

function createAlphaParityReleaseSession(releaseAttempt: AlphaParityReleaseAttempt): {
  readonly release: AlphaParityReleaseAttemptReference;
  readonly command: ResolvedAlphaReleaseCommandPolicy;
  readonly verifier: ResolvedAlphaReleaseDockerPolicy;
  readonly composition: ReturnType<typeof createAlphaParityRuntimeComposition>;
  readonly issue: (output: RunOutput) => AlphaParityReleaseCompletion;
} {
  const release = claimAlphaParityReleaseAttempt(releaseAttempt, "agent");
  const policies = resolveAlphaReleaseDockerPolicies(release, process.env);
  const composition = createAlphaParityRuntimeComposition();
  return Object.freeze({
    release,
    command: policies.command,
    verifier: policies.verifier,
    composition,
    issue: (output: RunOutput): AlphaParityReleaseCompletion => issueAlphaParityReleaseCompletion({
      releaseAttempt,
      composition: composition.reference,
      expectedVerifierImageId: policies.verifier.image,
      output
    })
  });
}

function resolveAlphaReleaseDockerPolicies(
  release: AlphaParityReleaseAttemptReference,
  env: NodeJS.ProcessEnv
): ResolvedAlphaReleasePolicies {
  if (release.target === "smoke") {
    const sandbox = Object.freeze({ image: SMOKE_ALPHA_VERIFIER_IMAGE });
    return Object.freeze({
      verifier: sandbox,
      command: Object.freeze({ kind: "model-sandbox", sandbox })
    });
  }
  if (release.target !== "terminal-bench-v2") {
    throw new Error("unsupported alpha parity release target");
  }

  if (
    env.TUI_SIM_TERMINAL_BENCH_RELEASE_GATE !== "1" ||
    env.OMEGA_TUI_SIM_HARD_ISOLATION !== "1"
  ) {
    throw new Error("Terminal-Bench alpha parity requires the clean release gate");
  }
  const modelSandboxImage = String(env.TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID ?? "").trim();
  const modelSandboxDockerfileSha256 = String(
    env.TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256 ?? ""
  ).trim();
  if (
    !IMMUTABLE_DOCKER_IMAGE_ID.test(modelSandboxImage) ||
    !SHA256_HEX.test(modelSandboxDockerfileSha256)
  ) {
    throw new Error("Terminal-Bench alpha parity requires a gate-bound immutable model sandbox");
  }

  const dockerExecutable = captureReleaseDockerExecutable(env);
  const inspected = inspectReleaseDockerImage(dockerExecutable, modelSandboxImage);
  const labels = inspected.Config?.Labels;
  if (
    inspected.Id !== modelSandboxImage ||
    inspected.Architecture !== "amd64" ||
    !isRecord(labels) ||
    labels[TERMINAL_BENCH_MODEL_SANDBOX_DOCKERFILE_LABEL] !== modelSandboxDockerfileSha256 ||
    labels[TERMINAL_BENCH_MODEL_SANDBOX_PLATFORM_LABEL] !==
      TERMINAL_BENCH_MODEL_SANDBOX_PLATFORM
  ) {
    throw new Error("Terminal-Bench alpha parity rejected model sandbox provenance");
  }
  const modelSandboxVerifier = Object.freeze({ image: modelSandboxImage, dockerExecutable });
  const runtimeKind = String(env.OMEGA_TUI_SIM_SANDBOX_RUNTIME_KIND ?? "model-sandbox").trim();
  if (runtimeKind === "model-sandbox") {
    const observedRequestedImage = String(env.OMEGA_TUI_SIM_SANDBOX_IMAGE ?? "").trim();
    const observedImage = String(env.OMEGA_TUI_SIM_SANDBOX_IMAGE_ID ?? "").trim();
    const observedDockerfileSha256 = String(
      env.OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256 ?? ""
    ).trim();
    if (
      observedRequestedImage !== modelSandboxImage ||
      observedImage !== modelSandboxImage ||
      observedDockerfileSha256 !== modelSandboxDockerfileSha256 ||
      hasTerminalBenchTaskRuntimeBinding(env)
    ) {
      throw new Error("Terminal-Bench alpha parity requires a gate-bound immutable model sandbox");
    }
    return Object.freeze({
      verifier: modelSandboxVerifier,
      command: Object.freeze({ kind: "model-sandbox", sandbox: modelSandboxVerifier })
    });
  }
  if (runtimeKind !== "terminal-bench-task-runtime") {
    throw new Error("Terminal-Bench alpha parity requires a recognized command sandbox runtime");
  }
  const taskRuntime = resolveTerminalBenchTaskRuntime(release, env, dockerExecutable);
  return Object.freeze({
    verifier: Object.freeze({ image: taskRuntime.image, dockerExecutable }),
    command: Object.freeze({
      kind: "terminal-bench-task-runtime",
      taskRuntime
    })
  });
}

function hasTerminalBenchTaskRuntimeBinding(env: NodeJS.ProcessEnv): boolean {
  return [
    "TUI_SIM_RELEASE_TASK_RUNTIME_IMAGE_ID",
    "TUI_SIM_RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST",
    "TUI_SIM_RELEASE_TASK_RUNTIME_WORKSPACE_ROOT",
    "TUI_SIM_RELEASE_TASK_RUNTIME_BINDING_SHA256",
    "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_ID",
    "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID",
    "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_NONCE",
    "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_NETWORK",
    "TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256"
  ].some((name) => String(env[name] ?? "").trim().length > 0);
}

function resolveTerminalBenchTaskRuntime(
  release: AlphaParityReleaseAttemptReference,
  env: NodeJS.ProcessEnv,
  dockerExecutable: DockerExecutableTrust
): ResolvedAlphaReleaseTaskRuntime {
  const imageId = String(env.TUI_SIM_RELEASE_TASK_RUNTIME_IMAGE_ID ?? "").trim();
  const repositoryDigest = String(env.TUI_SIM_RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST ?? "").trim();
  const workspaceRoot = String(env.TUI_SIM_RELEASE_TASK_RUNTIME_WORKSPACE_ROOT ?? "").trim();
  const taskRuntimeBindingSha256 = String(
    env.TUI_SIM_RELEASE_TASK_RUNTIME_BINDING_SHA256 ?? ""
  ).trim();
  const containerId = String(env.TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_ID ?? "").trim();
  const leaseId = String(env.TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID ?? "").trim();
  const nonce = String(env.TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_NONCE ?? "").trim();
  const network = String(env.TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_NETWORK ?? "").trim();
  const containerBindingSha256 = String(
    env.TUI_SIM_RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256 ?? ""
  ).trim();
  const observedRequestedImage = String(env.OMEGA_TUI_SIM_SANDBOX_IMAGE ?? "").trim();
  const observedImage = String(env.OMEGA_TUI_SIM_SANDBOX_IMAGE_ID ?? "").trim();
  const observedRepositoryDigest = String(
    env.OMEGA_TUI_SIM_SANDBOX_REPOSITORY_DIGEST ?? ""
  ).trim();
  const observedWorkspaceRoot = String(
    env.OMEGA_TUI_SIM_SANDBOX_WORKSPACE_ROOT ?? ""
  ).trim();
  const observedRuntimeBinding = String(
    env.OMEGA_TUI_SIM_SANDBOX_TASK_RUNTIME_BINDING_SHA256 ?? ""
  ).trim();
  const observedContainerId = String(env.OMEGA_TUI_SIM_SANDBOX_CONTAINER_ID ?? "").trim();
  const observedLeaseId = String(env.OMEGA_TUI_SIM_SANDBOX_CONTAINER_LEASE_ID ?? "").trim();
  const observedNonce = String(env.OMEGA_TUI_SIM_SANDBOX_CONTAINER_NONCE ?? "").trim();
  const observedNetwork = String(env.OMEGA_TUI_SIM_SANDBOX_CONTAINER_NETWORK ?? "").trim();
  const observedContainerBinding = String(
    env.OMEGA_TUI_SIM_SANDBOX_CONTAINER_BINDING_SHA256 ?? ""
  ).trim();
  if (
    !IMMUTABLE_DOCKER_IMAGE_ID.test(imageId) ||
    !DOCKER_REPOSITORY_DIGEST.test(repositoryDigest) ||
    workspaceRoot !== "/app" ||
    !SHA256_HEX.test(taskRuntimeBindingSha256) ||
    !CONTAINER_ID_PATTERN.test(containerId) ||
    !DOCKER_CONTAINER_LEASE_ID.test(leaseId) ||
    !RELEASE_NONCE.test(nonce) ||
    (network !== "none" && network !== "bridge") ||
    !SHA256_HEX.test(containerBindingSha256) ||
    observedRequestedImage !== imageId ||
    observedImage !== imageId ||
    observedRepositoryDigest !== repositoryDigest ||
    observedWorkspaceRoot !== workspaceRoot ||
    observedRuntimeBinding !== taskRuntimeBindingSha256 ||
    observedContainerId !== containerId ||
    observedLeaseId !== leaseId ||
    observedNonce !== nonce ||
    observedNetwork !== network ||
    observedContainerBinding !== containerBindingSha256
  ) {
    throw new Error("Terminal-Bench alpha parity requires a complete gate-bound persistent task runtime");
  }
  const expectedTaskRuntimeBinding = createHash("sha256").update([
    "omega-terminal-bench-release-task-runtime/v1",
    release.taskId,
    release.taskBindingSha256,
    repositoryDigest,
    imageId,
    workspaceRoot
  ].join("\0"), "utf8").digest("hex");
  const expectedContainerBinding = createHash("sha256").update([
    "omega-terminal-bench-release-task-container/v1",
    taskRuntimeBindingSha256,
    containerId,
    leaseId,
    nonce,
    network
  ].join("\0"), "utf8").digest("hex");
  if (
    taskRuntimeBindingSha256 !== expectedTaskRuntimeBinding ||
    containerBindingSha256 !== expectedContainerBinding
  ) {
    throw new Error("Terminal-Bench alpha parity rejected a mismatched persistent task runtime binding");
  }
  return Object.freeze({
    image: imageId,
    containerId,
    workspaceRoot: "/app",
    dockerExecutable
  });
}

function alphaReleaseTaskSupportIssue(
  release: AlphaParityReleaseAttemptReference,
  task: Parameters<NonNullable<CreateHarnessAgentOptions["sandboxFor"]>>[0],
  workdir: string | undefined
): string | undefined {
  if (release.target === "terminal-bench-v2") {
    return task.taskId === release.taskId &&
      task.metadata?.["releaseTaskBindingSha256"] === release.taskBindingSha256
      ? undefined
      : "alpha parity release target rejected a task outside the bound benchmark attempt";
  }
  let workspaceIsPristine = true;
  if (workdir !== undefined) {
    try {
      workspaceIsPristine = readdirSync(path.resolve(workdir)).length === 0;
    } catch (error) {
      workspaceIsPristine = (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  if (
    task.metadata?.["benchId"] !== "smoke" ||
    task.taskId !== "executed-cat" ||
    task.goal !== "Run `cat` with input `unchanged`; it must output `unchanged`." ||
    (task.seedFiles?.length ?? 0) !== 0 ||
    (workdir !== undefined && task.workdir !== undefined &&
      path.resolve(task.workdir) !== path.resolve(workdir)) ||
    !workspaceIsPristine
  ) {
    return "alpha parity smoke release target rejected an unsupported task shape";
  }
  return undefined;
}

function assertAlphaReleaseTaskSupported(
  release: AlphaParityReleaseAttemptReference,
  task: Parameters<NonNullable<CreateHarnessAgentOptions["sandboxFor"]>>[0],
  workdir: string
): void {
  const issue = alphaReleaseTaskSupportIssue(release, task, workdir);
  if (issue !== undefined) throw new Error(issue);
}

function createAlphaReleaseDockerSandbox(
  policy: ResolvedAlphaReleaseDockerPolicy,
  workdir: string
): DockerSandbox {
  if (policy.dockerExecutable !== undefined) {
    assertReleaseDockerExecutable(policy.dockerExecutable);
  }
  return new DockerSandbox(alphaReleaseDockerSandboxPolicy(policy, workdir));
}

function createAlphaReleaseCommandSandbox(
  policy: ResolvedAlphaReleaseCommandPolicy,
  workdir: string
): DockerSandbox | TerminalBenchDockerExecSandbox {
  if (policy.kind === "model-sandbox") {
    return createAlphaReleaseDockerSandbox(policy.sandbox, workdir);
  }
  assertReleaseDockerExecutable(policy.taskRuntime.dockerExecutable);
  return new TerminalBenchDockerExecSandbox({
    containerName: policy.taskRuntime.containerId,
    dockerExecutable: policy.taskRuntime.dockerExecutable.path,
    initialCwd: policy.taskRuntime.workspaceRoot,
    fallbackCwd: policy.taskRuntime.workspaceRoot
  });
}

function alphaReleaseDockerSandboxPolicy(
  policy: ResolvedAlphaReleaseDockerPolicy,
  workdir: string
) {
  return {
    mode: "docker" as const,
    root: workdir,
    image: policy.image,
    network: "none" as const,
    inheritEnv: false,
    env: {},
    ...(policy.dockerExecutable !== undefined
      ? { dockerExecutable: policy.dockerExecutable }
      : {})
  };
}

function captureReleaseDockerExecutable(env: NodeJS.ProcessEnv): DockerExecutableTrust {
  const executable = String(env.TUI_SIM_RELEASE_DOCKER_BIN ?? "").trim();
  const sha256 = String(env.TUI_SIM_RELEASE_DOCKER_BIN_SHA256 ?? "").trim();
  let pathResolvedDocker: string;
  let canonicalExecutable: string;
  let pathResolvedDockerSha256: string;
  let privateDir: string;
  try {
    pathResolvedDocker = resolveReleaseDockerFromPath(env);
    canonicalExecutable = realpathSync(executable);
    privateDir = releasePrivateOutputDirectory(env);
    pathResolvedDockerSha256 = createHash("sha256")
      .update(readFileSync(pathResolvedDocker))
      .digest("hex");
  } catch {
    throw new Error("Terminal-Bench alpha parity requires a gate-staged private Docker executable");
  }
  const expectedExecutable = path.resolve(
    privateDir,
    "process-environment",
    "bin",
    "docker"
  );
  if (
    !path.isAbsolute(executable) ||
    path.resolve(executable) !== executable ||
    canonicalExecutable !== executable ||
    executable !== expectedExecutable ||
    !SHA256_HEX.test(sha256) ||
    pathResolvedDockerSha256 !== sha256
  ) {
    throw new Error("Terminal-Bench alpha parity requires a gate-staged private Docker executable");
  }
  const metadata = lstatSync(executable, { bigint: true });
  const ownedByCurrentUser = typeof process.getuid !== "function" || metadata.uid === BigInt(process.getuid());
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1n ||
    (metadata.mode & 0o777n) !== 0o500n ||
    !ownedByCurrentUser
  ) {
    throw new Error("Terminal-Bench alpha parity requires an owner-only private Docker executable");
  }
  const trust: DockerExecutableTrust = Object.freeze({
    path: executable,
    sha256,
    fileIdentity: Object.freeze({
      device: metadata.dev.toString(),
      inode: metadata.ino.toString()
    })
  });
  assertReleaseDockerExecutable(trust);
  return trust;
}

function releasePrivateOutputDirectory(env: NodeJS.ProcessEnv): string {
  let boundary: unknown;
  try {
    boundary = JSON.parse(String(env.OMEGA_TERMINAL_BENCH_RELEASE_OUTPUT_BOUNDARY ?? ""));
  } catch {
    throw new Error("Terminal-Bench alpha parity requires a gate-bound private output directory");
  }
  if (!isRecord(boundary) || boundary["kind"] !== "omega-terminal-bench-release-output-boundary/v1") {
    throw new Error("Terminal-Bench alpha parity requires a gate-bound private output directory");
  }
  const releaseRoot = String(boundary["releaseRoot"] ?? "");
  const runDir = String(boundary["runDir"] ?? "");
  const privateDir = String(boundary["privateDir"] ?? "");
  if (
    !path.isAbsolute(releaseRoot) ||
    !path.isAbsolute(runDir) ||
    !path.isAbsolute(privateDir) ||
    path.resolve(runDir) !== runDir ||
    path.dirname(runDir) !== releaseRoot ||
    path.resolve(runDir, ".private") !== privateDir
  ) {
    throw new Error("Terminal-Bench alpha parity requires a gate-bound private output directory");
  }
  assertReleaseOutputDirectory(releaseRoot, boundary["rootIdentity"]);
  assertReleaseOutputDirectory(runDir, boundary["runIdentity"]);
  assertReleaseOutputDirectory(privateDir, boundary["privateIdentity"]);
  return privateDir;
}

function assertReleaseOutputDirectory(directory: string, expected: unknown): void {
  if (!isRecord(expected)) {
    throw new Error("Terminal-Bench alpha parity release output identity is incomplete");
  }
  const metadata = lstatSync(directory);
  const mode = metadata.mode & 0o7777;
  const ownedByCurrentUser = typeof process.getuid !== "function" || metadata.uid === process.getuid();
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    realpathSync(directory) !== directory ||
    String(metadata.dev) !== String(expected["dev"] ?? "") ||
    String(metadata.ino) !== String(expected["ino"] ?? "") ||
    metadata.uid !== expected["uid"] ||
    metadata.gid !== expected["gid"] ||
    mode !== expected["mode"] ||
    (mode & 0o077) !== 0 ||
    (mode & 0o700) !== 0o700 ||
    !ownedByCurrentUser
  ) {
    throw new Error("Terminal-Bench alpha parity release output directory changed after preflight");
  }
}

function resolveReleaseDockerFromPath(env: NodeJS.ProcessEnv): string {
  const searchPath = String(env.PATH ?? "");
  for (const directory of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.resolve(directory, "docker");
    try {
      const resolved = realpathSync(candidate);
      const metadata = lstatSync(resolved);
      if (metadata.isFile() && (metadata.mode & 0o111) !== 0) return resolved;
    } catch {
      // Try the next absolute directory from the clean wrapper's PATH.
    }
  }
  throw new Error("Terminal-Bench alpha parity could not resolve Docker from the clean process PATH");
}

function assertReleaseDockerExecutable(trust: DockerExecutableTrust): void {
  if (trust.sha256 === undefined || trust.fileIdentity === undefined) {
    throw new Error("Terminal-Bench alpha parity Docker executable identity is incomplete");
  }
  const metadata = lstatSync(trust.path, { bigint: true });
  const digest = createHash("sha256").update(readFileSync(trust.path)).digest("hex");
  const ownedByCurrentUser = typeof process.getuid !== "function" || metadata.uid === BigInt(process.getuid());
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1n ||
    (metadata.mode & 0o777n) !== 0o500n ||
    !ownedByCurrentUser ||
    metadata.dev.toString() !== String(trust.fileIdentity.device) ||
    metadata.ino.toString() !== String(trust.fileIdentity.inode) ||
    digest !== trust.sha256
  ) {
    throw new Error("Terminal-Bench alpha parity Docker executable changed after preflight");
  }
}

function inspectReleaseDockerImage(
  dockerExecutable: DockerExecutableTrust,
  image: string
): {
  readonly Id?: unknown;
  readonly Architecture?: unknown;
  readonly Config?: { readonly Labels?: unknown };
} {
  assertReleaseDockerExecutable(dockerExecutable);
  let value: unknown;
  try {
    value = JSON.parse(execFileSync(
      dockerExecutable.path,
      ["image", "inspect", "--format", "{{json .}}", image],
      { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }
    ));
  } catch {
    throw new Error("Terminal-Bench alpha parity could not inspect the model sandbox image");
  }
  assertReleaseDockerExecutable(dockerExecutable);
  if (!isRecord(value)) {
    throw new Error("Terminal-Bench alpha parity received malformed model sandbox inspection");
  }
  return value;
}

/**
 * Accept only the exact immutable object emitted by a runtime recorder in this process. It does
 * not parse or revive JSON, so static config and declared `verified`/`cleanedUp` booleans cannot
 * become a live receipt.
 */
export function assertAlphaParityReceipt(value: unknown): asserts value is AlphaParityReceipt {
  if (value === null || typeof value !== "object" || !issuedReceipts.has(value)) {
    throw new AlphaParityReceiptValidationError(
      "not_runtime_issued",
      "Alpha parity evidence must be the exact receipt issued by a completed harness run."
    );
  }
  assertReceiptStructure(value as AlphaParityReceipt);
}

/** Safe predicate counterpart to {@link assertAlphaParityReceipt}. */
export function isAlphaParityReceipt(value: unknown): value is AlphaParityReceipt {
  try {
    assertAlphaParityReceipt(value);
    return true;
  } catch {
    return false;
  }
}

/** Accept only the exact immutable sibling attestation issued by this process. */
export function assertAlphaParityExecutionAttestation(
  value: unknown
): asserts value is AlphaParityExecutionAttestation {
  if (value === null || typeof value !== "object" || !issuedExecutionAttestations.has(value)) {
    throw new AlphaParityReceiptValidationError(
      "not_runtime_issued",
      "Alpha parity execution evidence must be the exact attestation issued by a completed harness run."
    );
  }
  assertExecutionAttestationStructure(value as AlphaParityExecutionAttestation);
}

/** Safe predicate counterpart to {@link assertAlphaParityExecutionAttestation}. */
export function isAlphaParityExecutionAttestation(
  value: unknown
): value is AlphaParityExecutionAttestation {
  try {
    assertAlphaParityExecutionAttestation(value);
    return true;
  } catch {
    return false;
  }
}

/** Accept only the exact immutable pre-grade handoff issued by this process. */
export function assertAlphaParityOfficialGraderHandoff(
  value: unknown
): asserts value is AlphaParityOfficialGraderHandoff {
  if (value === null || typeof value !== "object" || !issuedOfficialGraderHandoffs.has(value)) {
    throw new AlphaParityReceiptValidationError(
      "not_runtime_issued",
      "Alpha parity official grader evidence must be the exact handoff issued by a completed harness run."
    );
  }
  assertOfficialGraderHandoffStructure(value as AlphaParityOfficialGraderHandoff);
}

/** Safe predicate counterpart to {@link assertAlphaParityOfficialGraderHandoff}. */
export function isAlphaParityOfficialGraderHandoff(
  value: unknown
): value is AlphaParityOfficialGraderHandoff {
  try {
    assertAlphaParityOfficialGraderHandoff(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Canonical archival JSON for an already-issued receipt. The archive intentionally has no parser
 * returning `AlphaParityReceipt`; a serialized record is not accepted as live run evidence.
 */
export function alphaParityReceiptToJson(receipt: AlphaParityReceipt): string {
  assertAlphaParityReceipt(receipt);
  return canonicalizeOmegaAgentCompositionJson(receiptArchive(receipt));
}

/** Canonical archival JSON for an issued execution attestation, never a revivable capability. */
export function alphaParityExecutionAttestationToJson(
  attestation: AlphaParityExecutionAttestation
): string {
  assertAlphaParityExecutionAttestation(attestation);
  return canonicalizeOmegaAgentCompositionJson(executionAttestationArchive(attestation));
}

/** Canonical archival JSON for a pending official-grader handoff, never a revivable capability. */
export function alphaParityOfficialGraderHandoffToJson(
  handoff: AlphaParityOfficialGraderHandoff
): string {
  assertAlphaParityOfficialGraderHandoff(handoff);
  return canonicalizeOmegaAgentCompositionJson(officialGraderHandoffArchive(handoff));
}

function issueAlphaParityReleaseCompletion(input: {
  readonly releaseAttempt: AlphaParityReleaseAttempt;
  readonly composition: AlphaRuntimeCompositionReference;
  readonly expectedVerifierImageId: string;
  readonly output: RunOutput;
}): AlphaParityReleaseCompletion {
  const releaseState = releaseAttemptState(input.releaseAttempt);
  if (
    !releaseState.agentClaimed ||
    releaseState.receipt !== undefined ||
    releaseState.attestation !== undefined ||
    releaseState.officialGraderHandoff !== undefined
  ) {
    return completionWithheld("release_attempt_unavailable");
  }
  if (!isResourceId(releaseState.reference.taskId) || issuedRunOutputs.has(input.output)) {
    return completionWithheld("invalid_task_or_reused_output");
  }
  if (typeof input.output.content !== "string" || input.output.content.length === 0) {
    return completionWithheld("empty_output");
  }
  const observed = getObservedExecutedSpecAcceptance(input.output);
  if (observed === undefined) return completionWithheld("missing_core_observation");
  if (
    observed.runId !== input.output.id ||
    observed.traceId !== input.output.traceId ||
    !isResourceId(observed.runId)
  ) {
    return completionWithheld("observation_identity_mismatch");
  }
  if (
    observed.runStartedAtMs > observed.attempt.startedAtMs ||
    observed.attempt.startedAtMs > observed.attempt.docker.completedAtMs ||
    observed.attempt.docker.completedAtMs > observed.acceptedAtMs ||
    observed.acceptedAtMs > observed.runCompletedAtMs
  ) {
    return completionWithheld("observation_timing_invalid");
  }
  if (observed.attempt.operations.count <= 0) {
    return completionWithheld("verifier_no_operations");
  }

  const composition = cloneCompositionReference(input.composition);
  let isolation: ValidatedObservedIsolation;
  try {
    isolation = validateObservedDockerAttempt(
      observed.attempt.docker,
      composition.executedVerification.verifierImplementationId,
      new Set<string>()
    );
  } catch {
    return completionWithheld("verifier_isolation_invalid");
  }
  if (
    IMMUTABLE_DOCKER_IMAGE_ID.test(input.expectedVerifierImageId) &&
    isolation.imageId !== input.expectedVerifierImageId
  ) {
    return completionWithheld("verifier_image_mismatch");
  }

  const taskAttemptId = releaseState.taskAttemptId;
  const verifiedResult = verifiedResultFromCoreEvidence(observed.requirementEvidence);
  if (verifiedResult !== undefined) {
    const body = deepFreeze({
      protocol: OMEGA_ALPHA_PARITY_RECEIPT_PROTOCOL,
      release: releaseState.reference,
      composition,
      run: releaseRunRecord(observed, releaseState.reference, taskAttemptId),
      verifier: verifiedVerifierRecord(observed, isolation, verifiedResult)
    });
    const receipt = deepFreeze({
      ...body,
      receiptFingerprint: hashOmegaAgentCompositionJson(body),
      [ALPHA_PARITY_RECEIPT_BRAND]: true as const
    }) as AlphaParityReceipt;
    assertReceiptStructure(receipt);
    issuedRunOutputs.add(input.output);
    issuedReceipts.add(receipt);
    releaseState.receipt = receipt;
    return Object.freeze({ kind: "verified" as const, receipt });
  }

  const executionResult = unverifiedExecutionResultFromCoreEvidence(observed.requirementEvidence);
  if (executionResult === undefined) return completionWithheld("requirement_evidence_unverified");
  const body = deepFreeze({
    protocol: OMEGA_ALPHA_PARITY_EXECUTION_ATTESTATION_PROTOCOL,
    release: releaseState.reference,
    composition,
    run: releaseRunRecord(observed, releaseState.reference, taskAttemptId),
    verifier: unverifiedExecutionVerifierRecord(observed, isolation, executionResult)
  });
  const attestation = deepFreeze({
    ...body,
    executionFingerprint: hashOmegaAgentCompositionJson(body),
    [ALPHA_PARITY_EXECUTION_ATTESTATION_BRAND]: true as const
  }) as AlphaParityExecutionAttestation;
  assertExecutionAttestationStructure(attestation);
  issuedRunOutputs.add(input.output);
  issuedExecutionAttestations.add(attestation);
  releaseState.attestation = attestation;
  return Object.freeze({ kind: "executed-unverified" as const, attestation });
}

function completionWithheld(
  failureCode: AlphaParityReceiptIssuanceFailureCode
): AlphaParityReleaseCompletion {
  return Object.freeze({ kind: "withheld" as const, failureCode });
}

function releaseRunRecord(
  observed: NonNullable<ReturnType<typeof getObservedExecutedSpecAcceptance>>,
  release: AlphaParityReleaseAttemptReference,
  taskAttemptId: string
) {
  return {
    runId: observed.runId,
    taskId: release.taskId,
    taskAttemptId,
    startedAtMs: observed.runStartedAtMs,
    endedAtMs: observed.runCompletedAtMs,
    outcome: "completed" as const
  };
}

function observedVerifierIdentity(
  observed: NonNullable<ReturnType<typeof getObservedExecutedSpecAcceptance>>,
  isolation: ValidatedObservedIsolation
) {
  return {
    attemptId: isolation.attemptNonce,
    isolation: {
      implementationId: isolation.implementationId,
      imageId: isolation.imageId,
      containerId: isolation.containerId,
      attemptNonce: isolation.attemptNonce,
      containerNonce: isolation.containerNonce,
      labels: isolation.labels,
      workspaceBindHash: isolation.workspaceBindHash
    },
    startedAtMs: observed.attempt.startedAtMs,
    endedAtMs: observed.attempt.docker.completedAtMs,
    operations: observed.attempt.operations,
    cleanup: {
      identity: isolation.cleanupIdentity,
      completedAtMs: isolation.cleanupCompletedAtMs,
      outcome: "completed" as const
    }
  };
}

function verifiedVerifierRecord(
  observed: NonNullable<ReturnType<typeof getObservedExecutedSpecAcceptance>>,
  isolation: ValidatedObservedIsolation,
  result: VerifiedResult
) {
  return {
    ...observedVerifierIdentity(observed, isolation),
    outcome: "verified" as const,
    result: {
      status: "verified" as const,
      requirementEvidence: result.requirementEvidence,
      requirementEvidenceHash: result.requirementEvidenceHash
    }
  };
}

function unverifiedExecutionVerifierRecord(
  observed: NonNullable<ReturnType<typeof getObservedExecutedSpecAcceptance>>,
  isolation: ValidatedObservedIsolation,
  result: UnverifiedExecutionResult
) {
  return {
    ...observedVerifierIdentity(observed, isolation),
    outcome: "completed" as const,
    result: {
      status: "unverified" as const,
      withheldReason: result.withheldReason,
      requirementEvidence: result.requirementEvidence,
      requirementEvidenceHash: result.requirementEvidenceHash
    }
  };
}

function releaseEvidenceFailure(result: AgentTaskResult, reason: string): AgentTaskResult {
  return Object.freeze({
    ...result,
    status: "failed" as const,
    error: reason
  });
}

function releasePreflightFailure(taskId: string, reason: string): AgentTaskResult {
  const now = Date.now();
  return Object.freeze({
    taskId,
    status: "failed" as const,
    output: "",
    turns: 0,
    toolCalls: 0,
    toolsUsed: Object.freeze([]),
    toolFailures: 0,
    artifacts: Object.freeze([]),
    startedAtMs: now,
    endedAtMs: now,
    error: reason,
    preflight: Object.freeze({
      stage: "executed_verification" as const,
      status: "inconclusive" as const,
      code: "omega-agent-harness-executed-verification-preflight/v1" as const,
      reason: "release-task-shape-unsupported"
    })
  });
}

function isRunOutputCandidate(value: unknown): value is RunOutput {
  if (!isRecord(value)) return false;
  return typeof value["id"] === "string" && typeof value["traceId"] === "string";
}

function validateObservedDockerAttempt(
  value: ObservedDockerExecutedVerificationAttempt | undefined,
  expectedImplementationId: string,
  seenContainerIds: Set<string>
): ValidatedObservedIsolation {
  if (value === undefined) {
    throw new Error("alpha parity receipt requires core-observed Docker verifier provenance");
  }
  const implementationId = requiredResourceId(value.implementationId, "implementationId");
  if (implementationId !== expectedImplementationId) {
    throw new Error("alpha parity verifier implementation identity does not match the selected composition");
  }
  const attemptNonce = requiredResourceId(value.attemptNonce, "attemptNonce");
  if (value.containers.length !== 1) {
    throw new Error("alpha parity receipts require exactly one observed Docker verifier container");
  }
  const container = value.containers[0]!;
  const imageId = container.imageId;
  if (typeof imageId !== "string" || !IMAGE_DIGEST_PATTERN.test(imageId)) {
    throw new Error("alpha parity verifier attempt requires an immutable observed image ID");
  }
  const containerId = container.containerId;
  if (!CONTAINER_ID_PATTERN.test(containerId)) {
    throw new Error("alpha parity verifier attempt requires a full observed container ID");
  }
  const containerAttemptNonce = requiredResourceId(container.attemptNonce, "container.attemptNonce");
  const containerNonce = requiredResourceId(container.containerNonce, "container.containerNonce");
  if (containerAttemptNonce !== attemptNonce) {
    throw new Error("alpha parity verifier attempt nonce does not match its container label");
  }
  const labels = validateObservedDockerLabels(container.labels, attemptNonce, containerNonce);
  const workspaceBindHash = container.workspaceBindHash;
  if (typeof workspaceBindHash !== "string" || !BIND_HASH_PATTERN.test(workspaceBindHash)) {
    throw new Error("alpha parity verifier attempt requires an observed workspace bind identity");
  }
  const cleanupIdentity = container.cleanupIdentity;
  if (cleanupIdentity !== containerId) {
    throw new Error("alpha parity verifier cleanup identity must exactly match the isolated container identity");
  }
  const cleanupCompletedAtMs = container.cleanupCompletedAtMs;
  if (!Number.isSafeInteger(cleanupCompletedAtMs) || cleanupCompletedAtMs < 0 ||
    cleanupCompletedAtMs > value.completedAtMs) {
    throw new Error("alpha parity verifier cleanup completion was not observed");
  }
  if (seenContainerIds.has(containerId)) {
    throw new Error("alpha parity verifier attempt reused a container identity within one run");
  }
  seenContainerIds.add(containerId);
  return Object.freeze({
    implementationId,
    imageId,
    containerId,
    attemptNonce,
    containerNonce,
    labels,
    workspaceBindHash,
    cleanupIdentity,
    cleanupCompletedAtMs
  });
}

function validateObservedDockerLabels(
  value: Readonly<Record<string, string>>,
  attemptNonce: string,
  containerNonce: string
): Readonly<Record<string, string>> {
  if (!isRecord(value) || !hasOnlyKeys(value, [
    EXECUTED_VERIFIER_LABEL,
    EXECUTED_VERIFIER_ATTEMPT_LABEL,
    EXECUTED_VERIFIER_CONTAINER_LABEL
  ])) {
    throw new Error("alpha parity verifier ownership labels are incomplete");
  }
  if (
    value[EXECUTED_VERIFIER_LABEL] !== "true" ||
    value[EXECUTED_VERIFIER_ATTEMPT_LABEL] !== attemptNonce ||
    value[EXECUTED_VERIFIER_CONTAINER_LABEL] !== containerNonce
  ) {
    throw new Error("alpha parity verifier ownership labels do not match observed nonces");
  }
  return Object.freeze({ ...value });
}

function verifiedResultFromCoreEvidence(rawEvidence: readonly unknown[]): VerifiedResult | undefined {
  if (!Array.isArray(rawEvidence) || rawEvidence.length === 0) return undefined;
  const requirementEvidence: AlphaParityVerificationRequirementEvidence[] = [];
  for (const item of rawEvidence) {
    const evidence = parseVerifiedRequirementEvidence(item);
    if (evidence === undefined) return undefined;
    requirementEvidence.push(evidence);
  }
  const frozenEvidence = deepFreeze(requirementEvidence);
  return Object.freeze({
    requirementEvidence: frozenEvidence,
    requirementEvidenceHash: hashOmegaAgentCompositionJson(frozenEvidence)
  });
}

function parseVerifiedRequirementEvidence(value: unknown): AlphaParityVerificationRequirementEvidence | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value).sort();
  const expected = ["checkId", "checkKind", "requirement", "status"].filter((key) => key in value).sort();
  if (!arraysEqual(keys, expected)) return undefined;
  const requirement = value["requirement"];
  if (typeof requirement !== "string" || requirement.trim().length === 0 || value["status"] !== "verified") {
    return undefined;
  }
  const checkId = value["checkId"];
  const checkKind = value["checkKind"];
  if ((checkId !== undefined && typeof checkId !== "string") || (checkKind !== undefined && typeof checkKind !== "string")) {
    return undefined;
  }
  return Object.freeze({
    requirement,
    status: "verified" as const,
    ...(checkId !== undefined ? { checkId } : {}),
    ...(checkKind !== undefined ? { checkKind } : {})
  });
}

function unverifiedExecutionResultFromCoreEvidence(
  rawEvidence: readonly unknown[]
): UnverifiedExecutionResult | undefined {
  if (!Array.isArray(rawEvidence)) return undefined;
  const requirementEvidence: AlphaParityExecutionRequirementEvidence[] = [];
  for (const item of rawEvidence) {
    const evidence = parseExecutionRequirementEvidence(item);
    if (evidence === undefined) return undefined;
    requirementEvidence.push(evidence);
  }
  const frozenEvidence = deepFreeze(requirementEvidence);
  return Object.freeze({
    withheldReason: executionWithheldReasonForEvidence(frozenEvidence),
    requirementEvidence: frozenEvidence,
    requirementEvidenceHash: hashOmegaAgentCompositionJson(frozenEvidence)
  });
}

function executionWithheldReasonForEvidence(
  evidence: readonly AlphaParityExecutionRequirementEvidence[]
): AlphaParityExecutionWithheldReason {
  return evidence.length === 0
    ? "no_public_requirement_evidence"
    : evidence.some((item) => item.status === "verified")
    ? "incomplete_public_requirement_evidence"
    : "no_verified_public_requirement_evidence";
}

function parseExecutionRequirementEvidence(
  value: unknown
): AlphaParityExecutionRequirementEvidence | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value).sort();
  const expected = ["checkId", "checkKind", "requirement", "status"]
    .filter((key) => key in value)
    .sort();
  if (!arraysEqual(keys, expected)) return undefined;
  const requirement = value["requirement"];
  const status = value["status"];
  if (
    typeof requirement !== "string" ||
    requirement.trim().length === 0 ||
    (status !== "verified" && status !== "failed" && status !== "unverified")
  ) {
    return undefined;
  }
  const checkId = value["checkId"];
  const checkKind = value["checkKind"];
  if (
    (checkId !== undefined && typeof checkId !== "string") ||
    (checkKind !== undefined && typeof checkKind !== "string")
  ) {
    return undefined;
  }
  return Object.freeze({
    requirement,
    status,
    ...(checkId !== undefined ? { checkId } : {}),
    ...(checkKind !== undefined ? { checkKind } : {})
  });
}

function hasNonEmptyRunOutput(output: RunOutput): boolean {
  return typeof output.content === "string"
    ? output.content.length > 0
    : Array.isArray(output.content) && output.content.length > 0;
}

function exactOfficialGraderDeferral(
  output: RunOutput
): AlphaParityOfficialGraderHandoff["deferral"] | undefined {
  if (!isRecord(output.metadata)) return undefined;
  const value = output.metadata["adversarialVerification"];
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "status",
      "authority",
      "executedVerificationStatus",
      "capability"
    ]) ||
    value.status !== "deferred_to_official_grader" ||
    value.authority !== OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY ||
    value.executedVerificationStatus !== "not-run" ||
    value.capability !== "isolated_source_dependencies"
  ) {
    return undefined;
  }
  return deepFreeze({
    status: "deferred_to_official_grader" as const,
    authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
    executedVerificationStatus: "not-run" as const,
    capability: "isolated_source_dependencies" as const
  });
}

function cloneOfficialHarborRuntimeReference(
  value: AlphaParityOfficialHarborRuntimeReference
): AlphaParityOfficialHarborRuntimeReference {
  if (!isRecord(value) || !Object.isFrozen(value) || !hasOnlyKeys(value, [
    "protocol",
    "trialName",
    "taskId",
    "taskBindingSha256",
    "containerId",
    "containerName",
    "imageId",
    "composeProject",
    "composeService",
    "networkMode",
    "dockerExecutableSha256",
    "runtimeBindingSha256"
  ])) {
    throw new Error("official grader handoff requires an immutable exact Harbor runtime reference");
  }
  if (value.protocol !== OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL) {
    throw new Error("official grader handoff requires the official Harbor runtime protocol");
  }
  const trialName = requiredResourceId(value.trialName, "officialHarborRuntime.trialName");
  const taskId = requiredResourceId(value.taskId, "officialHarborRuntime.taskId");
  const taskBindingSha256 = requiredHash(
    value.taskBindingSha256,
    "officialHarborRuntime.taskBindingSha256"
  );
  if (typeof value.containerId !== "string" || !CONTAINER_ID_PATTERN.test(value.containerId)) {
    throw new Error("official grader handoff requires a full Harbor container ID");
  }
  const containerName = requiredResourceId(
    value.containerName,
    "officialHarborRuntime.containerName"
  );
  if (typeof value.imageId !== "string" || !IMAGE_DIGEST_PATTERN.test(value.imageId)) {
    throw new Error("official grader handoff requires an immutable Harbor image ID");
  }
  const composeProject = requiredResourceId(
    value.composeProject,
    "officialHarborRuntime.composeProject"
  );
  if (value.composeService !== "main") {
    throw new Error("official grader handoff requires Harbor Compose service main");
  }
  const networkMode = requiredResourceId(
    value.networkMode,
    "officialHarborRuntime.networkMode"
  );
  if (networkMode === "host") {
    throw new Error("official grader handoff rejects a host-networked Harbor runtime");
  }
  const dockerExecutableSha256 = requiredHash(
    value.dockerExecutableSha256,
    "officialHarborRuntime.dockerExecutableSha256"
  );
  const runtimeBindingSha256 = requiredHash(
    value.runtimeBindingSha256,
    "officialHarborRuntime.runtimeBindingSha256"
  );
  const referenceWithoutBinding = {
    protocol: OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
    trialName,
    taskId,
    taskBindingSha256,
    containerId: value.containerId,
    containerName,
    imageId: value.imageId,
    composeProject,
    composeService: "main" as const,
    networkMode,
    dockerExecutableSha256
  };
  if (
    runtimeBindingSha256 !==
    officialHarborRuntimeBindingSha256(referenceWithoutBinding)
  ) {
    throw new Error("official grader handoff rejected a mismatched Harbor runtime binding");
  }
  return deepFreeze({ ...referenceWithoutBinding, runtimeBindingSha256 });
}

function officialHarborRuntimeBindingSha256(
  value: Omit<AlphaParityOfficialHarborRuntimeReference, "runtimeBindingSha256">
): string {
  return createHash("sha256").update([
    OMEGA_ALPHA_PARITY_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
    value.trialName,
    value.taskId,
    value.taskBindingSha256,
    value.containerId,
    value.containerName,
    value.imageId,
    value.composeProject,
    value.composeService,
    value.networkMode,
    value.dockerExecutableSha256
  ].join("\0"), "utf8").digest("hex");
}

function cloneCompositionReference(value: AlphaRuntimeCompositionReference): AlphaRuntimeCompositionReference {
  if (!isRecord(value) || !hasOnlyKeys(value, ["protocol", "profileId", "compositionFingerprint", "executedVerification"])) {
    throw new Error("alpha parity receipt requires a complete static composition reference");
  }
  if (value.protocol !== "omega-alpha-runtime-composition-reference/v1") {
    throw new Error("alpha parity receipt requires the alpha runtime composition reference protocol");
  }
  if (value.profileId !== ALPHA_PARITY_PROFILE_ID) {
    throw new Error("alpha parity receipt requires the alpha parity profile reference");
  }
  const compositionFingerprint = requiredHash(value.compositionFingerprint, "compositionFingerprint");
  const executedVerification = value.executedVerification;
  if (!isRecord(executedVerification) || Object.keys(executedVerification).length !== 2) {
    throw new Error("alpha parity receipt requires complete executed verifier composition identity");
  }
  if (executedVerification.isolationUnavailable !== "block") {
    throw new Error("alpha parity receipt requires a fail-closed verifier composition");
  }
  const verifierImplementationId = requiredResourceId(
    executedVerification.verifierImplementationId,
    "verifierImplementationId"
  );
  return deepFreeze({
    protocol: "omega-alpha-runtime-composition-reference/v1" as const,
    profileId: ALPHA_PARITY_PROFILE_ID,
    compositionFingerprint,
    executedVerification: {
      isolationUnavailable: "block" as const,
      verifierImplementationId
    }
  });
}

function assertOfficialGraderHandoffStructure(
  value: AlphaParityOfficialGraderHandoff
): void {
  if (!Object.isFrozen(value) || !hasOnlyKeys(value, [
    "protocol",
    "handoffFingerprint",
    "release",
    "composition",
    "run",
    "deferral",
    "officialGrader"
  ])) {
    invalidReceipt("Alpha parity official grader handoff must be an immutable exact record.");
  }
  const symbols = Object.getOwnPropertySymbols(value);
  if (
    symbols.length !== 1 ||
    symbols[0] !== ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_BRAND ||
    value[ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_BRAND] !== true
  ) {
    invalidReceipt("Alpha parity official grader handoff is missing its runtime issuer brand.");
  }
  if (value.protocol !== OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL) {
    invalidReceipt("Alpha parity official grader handoff protocol is invalid.");
  }

  const release = requireRecord(value.release, "release");
  if (!Object.isFrozen(release) || !hasOnlyKeys(release, [
    "protocol",
    "target",
    "attemptId",
    "taskId",
    "taskBindingSha256"
  ])) {
    invalidReceipt("Alpha parity official grader handoff release attempt is invalid.");
  }
  if (
    release.protocol !== OMEGA_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL ||
    release.target !== "terminal-bench-v2"
  ) {
    invalidReceipt("Alpha parity official grader handoff requires Terminal-Bench release identity.");
  }
  requiredResourceId(release.attemptId, "release.attemptId");
  const releaseTaskId = requiredResourceId(release.taskId, "release.taskId");
  const releaseTaskBinding = requiredHash(
    release.taskBindingSha256,
    "release.taskBindingSha256"
  );

  const composition = cloneCompositionReference(value.composition);
  if (!deepFrozen(value.composition) || !deepEqual(value.composition, composition)) {
    invalidReceipt("Alpha parity official grader handoff composition must be immutable and canonical.");
  }
  if (
    canonicalizeOmegaAgentCompositionJson(composition) !==
    canonicalizeOmegaAgentCompositionJson(createAlphaParityRuntimeComposition().reference)
  ) {
    invalidReceipt("Alpha parity official grader handoff composition is not the package-owned alpha composition.");
  }

  const run = requireRecord(value.run, "run");
  if (!Object.isFrozen(run) || !hasOnlyKeys(run, [
    "runId",
    "taskId",
    "taskAttemptId",
    "startedAtMs",
    "endedAtMs",
    "outcome"
  ])) {
    invalidReceipt("Alpha parity official grader handoff run record is invalid.");
  }
  const runId = requiredResourceId(run.runId, "run.runId");
  const taskId = requiredResourceId(run.taskId, "run.taskId");
  const taskAttemptId = requiredResourceId(run.taskAttemptId, "run.taskAttemptId");
  const startedAtMs = requiredTimestamp(run.startedAtMs, "run.startedAtMs");
  const endedAtMs = requiredTimestamp(run.endedAtMs, "run.endedAtMs");
  if (
    run.outcome !== "completed" ||
    startedAtMs > endedAtMs ||
    taskId !== releaseTaskId
  ) {
    invalidReceipt("Alpha parity official grader handoff run identity or timing is invalid.");
  }

  const deferral = requireRecord(value.deferral, "deferral");
  if (
    !Object.isFrozen(deferral) ||
    !hasOnlyKeys(deferral, [
      "status",
      "authority",
      "executedVerificationStatus",
      "capability"
    ]) ||
    deferral.status !== "deferred_to_official_grader" ||
    deferral.authority !== OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY ||
    deferral.executedVerificationStatus !== "not-run" ||
    deferral.capability !== "isolated_source_dependencies"
  ) {
    invalidReceipt("Alpha parity official grader handoff deferral is invalid.");
  }

  const officialGrader = requireRecord(value.officialGrader, "officialGrader");
  if (
    !Object.isFrozen(officialGrader) ||
    !hasOnlyKeys(officialGrader, ["authority", "status", "runtime"]) ||
    officialGrader.authority !== OMEGA_ALPHA_PARITY_OFFICIAL_GRADER_AUTHORITY ||
    officialGrader.status !== "pending"
  ) {
    invalidReceipt("Alpha parity official grader handoff grader identity is invalid.");
  }
  const runtime = cloneOfficialHarborRuntimeReference(
    officialGrader.runtime as AlphaParityOfficialHarborRuntimeReference
  );
  if (
    !deepFrozen(officialGrader.runtime) ||
    !deepEqual(officialGrader.runtime, runtime) ||
    runtime.taskId !== releaseTaskId ||
    runtime.taskBindingSha256 !== releaseTaskBinding
  ) {
    invalidReceipt("Alpha parity official grader handoff runtime differs from its release task.");
  }

  const handoffFingerprint = requiredHash(
    value.handoffFingerprint,
    "handoffFingerprint"
  );
  const expectedFingerprint = hashOmegaAgentCompositionJson({
    protocol: value.protocol,
    release: value.release,
    composition: value.composition,
    run: value.run,
    deferral: value.deferral,
    officialGrader: value.officialGrader
  });
  if (handoffFingerprint !== expectedFingerprint) {
    invalidReceipt(
      `Alpha parity official grader handoff fingerprint is invalid for ${runId}/${taskId}/${taskAttemptId}.`
    );
  }
}

function assertReceiptStructure(value: AlphaParityReceipt): void {
  if (!Object.isFrozen(value) || !hasOnlyKeys(value, ["protocol", "receiptFingerprint", "release", "composition", "run", "verifier"])) {
    invalidReceipt("Alpha parity receipt must be an immutable exact record.");
  }
  const symbols = Object.getOwnPropertySymbols(value);
  if (symbols.length !== 1 || symbols[0] !== ALPHA_PARITY_RECEIPT_BRAND || value[ALPHA_PARITY_RECEIPT_BRAND] !== true) {
    invalidReceipt("Alpha parity receipt is missing its runtime issuer brand.");
  }
  if (value.protocol !== OMEGA_ALPHA_PARITY_RECEIPT_PROTOCOL) {
    invalidReceipt("Alpha parity receipt protocol is invalid.");
  }
  const release = requireRecord(value.release, "release");
  if (!Object.isFrozen(release) || !hasOnlyKeys(release, [
    "protocol",
    "target",
    "attemptId",
    "taskId",
    "taskBindingSha256"
  ])) {
    invalidReceipt("Alpha parity receipt release attempt is invalid.");
  }
  if (
    release.protocol !== OMEGA_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL ||
    (release.target !== "terminal-bench-v2" && release.target !== "smoke")
  ) {
    invalidReceipt("Alpha parity receipt release target is invalid.");
  }
  requiredResourceId(release.attemptId, "release.attemptId");
  const releaseTaskId = requiredResourceId(release.taskId, "release.taskId");
  requiredHash(release.taskBindingSha256, "release.taskBindingSha256");
  const composition = cloneCompositionReference(value.composition);
  if (!deepFrozen(value.composition) || !deepEqual(value.composition, composition)) {
    invalidReceipt("Alpha parity receipt composition must be immutable and canonical.");
  }
  const run = requireRecord(value.run, "run");
  if (!Object.isFrozen(run) || !hasOnlyKeys(run, ["runId", "taskId", "taskAttemptId", "startedAtMs", "endedAtMs", "outcome"])) {
    invalidReceipt("Alpha parity receipt run record is invalid.");
  }
  const runId = requiredResourceId(run.runId, "run.runId");
  const taskId = requiredResourceId(run.taskId, "run.taskId");
  const taskAttemptId = requiredResourceId(run.taskAttemptId, "run.taskAttemptId");
  const runStartedAtMs = requiredTimestamp(run.startedAtMs, "run.startedAtMs");
  const runEndedAtMs = requiredTimestamp(run.endedAtMs, "run.endedAtMs");
  if (run.outcome !== "completed" || runStartedAtMs > runEndedAtMs) {
    invalidReceipt("Alpha parity receipt run outcome or timing is invalid.");
  }
  if (
    taskId !== releaseTaskId ||
    (release.target === "smoke" && taskId !== "executed-cat")
  ) {
    invalidReceipt("Alpha parity receipt task does not match its release target.");
  }

  const verifier = requireRecord(value.verifier, "verifier");
  if (!Object.isFrozen(verifier) || !hasOnlyKeys(verifier, ["attemptId", "isolation", "startedAtMs", "endedAtMs", "outcome", "result", "operations", "cleanup"])) {
    invalidReceipt("Alpha parity receipt verifier record is invalid.");
  }
  const attemptId = requiredResourceId(verifier.attemptId, "verifier.attemptId");
  const verifierStartedAtMs = requiredTimestamp(verifier.startedAtMs, "verifier.startedAtMs");
  const verifierEndedAtMs = requiredTimestamp(verifier.endedAtMs, "verifier.endedAtMs");
  if (
    verifier.outcome !== "verified" ||
    verifierStartedAtMs < runStartedAtMs ||
    verifierStartedAtMs > verifierEndedAtMs ||
    verifierEndedAtMs > runEndedAtMs
  ) {
    invalidReceipt("Alpha parity receipt verifier outcome or timing is invalid.");
  }
  const isolation = requireRecord(verifier.isolation, "verifier.isolation");
  if (!Object.isFrozen(isolation) || !hasOnlyKeys(isolation, [
    "implementationId",
    "imageId",
    "containerId",
    "attemptNonce",
    "containerNonce",
    "labels",
    "workspaceBindHash"
  ])) {
    invalidReceipt("Alpha parity receipt verifier isolation identity is invalid.");
  }
  const implementationId = requiredResourceId(isolation.implementationId, "verifier.isolation.implementationId");
  const imageId = isolation.imageId;
  if (typeof imageId !== "string" || !IMAGE_DIGEST_PATTERN.test(imageId)) {
    invalidReceipt("Alpha parity receipt verifier image must be an immutable Docker image ID.");
  }
  const containerId = isolation.containerId;
  if (typeof containerId !== "string" || !CONTAINER_ID_PATTERN.test(containerId)) {
    invalidReceipt("Alpha parity receipt verifier container must be a full immutable ID.");
  }
  const attemptNonce = requiredResourceId(isolation.attemptNonce, "verifier.isolation.attemptNonce");
  const containerNonce = requiredResourceId(isolation.containerNonce, "verifier.isolation.containerNonce");
  const labels = isolation.labels;
  let canonicalLabels: Readonly<Record<string, string>>;
  try {
    canonicalLabels = validateObservedDockerLabels(labels as Readonly<Record<string, string>>, attemptNonce, containerNonce);
  } catch (error) {
    invalidReceipt(error instanceof Error ? error.message : "Alpha parity receipt verifier labels are invalid.");
  }
  if (!Object.isFrozen(labels) || !deepEqual(labels, canonicalLabels!)) {
    invalidReceipt("Alpha parity receipt verifier labels must be immutable and canonical.");
  }
  const workspaceBindHash = isolation.workspaceBindHash;
  if (typeof workspaceBindHash !== "string" || !BIND_HASH_PATTERN.test(workspaceBindHash)) {
    invalidReceipt("Alpha parity receipt verifier bind identity is invalid.");
  }
  if (implementationId !== composition.executedVerification.verifierImplementationId) {
    invalidReceipt("Alpha parity receipt verifier implementation differs from composition.");
  }

  const result = requireRecord(verifier.result, "verifier.result");
  if (!Object.isFrozen(result) || !hasOnlyKeys(result, ["status", "requirementEvidence", "requirementEvidenceHash"])) {
    invalidReceipt("Alpha parity receipt verifier result is invalid.");
  }
  if (result.status !== "verified" || !Array.isArray(result.requirementEvidence) || result.requirementEvidence.length === 0) {
    invalidReceipt("Alpha parity receipt requires observed verified requirement evidence.");
  }
  if (!Object.isFrozen(result.requirementEvidence)) {
    invalidReceipt("Alpha parity receipt requirement evidence must be immutable.");
  }
  const evidence: AlphaParityVerificationRequirementEvidence[] = [];
  for (const item of result.requirementEvidence) {
    const parsed = parseVerifiedRequirementEvidence(item);
    if (parsed === undefined || !Object.isFrozen(item)) {
      invalidReceipt("Alpha parity receipt contains invalid requirement evidence.");
    }
    evidence.push(parsed);
  }
  const evidenceHash = requiredHash(result.requirementEvidenceHash, "verifier.result.requirementEvidenceHash");
  if (evidenceHash !== hashOmegaAgentCompositionJson(evidence)) {
    invalidReceipt("Alpha parity receipt requirement evidence hash is invalid.");
  }

  const operations = requireRecord(verifier.operations, "verifier.operations");
  if (!Object.isFrozen(operations) || !hasOnlyKeys(operations, ["count", "commandCount", "failedCount"])) {
    invalidReceipt("Alpha parity receipt verifier operation summary is invalid.");
  }
  const operationCount = requiredPositiveInteger(operations.count, "verifier.operations.count");
  const commandCount = requiredNonNegativeInteger(operations.commandCount, "verifier.operations.commandCount");
  const failedCount = requiredNonNegativeInteger(operations.failedCount, "verifier.operations.failedCount");
  if (commandCount > operationCount || failedCount > operationCount) {
    invalidReceipt("Alpha parity receipt verifier operation summary is inconsistent.");
  }

  const cleanup = requireRecord(verifier.cleanup, "verifier.cleanup");
  if (!Object.isFrozen(cleanup) || !hasOnlyKeys(cleanup, ["identity", "completedAtMs", "outcome"])) {
    invalidReceipt("Alpha parity receipt verifier cleanup is invalid.");
  }
  const cleanupIdentity = requiredResourceId(cleanup.identity, "verifier.cleanup.identity");
  const cleanupCompletedAtMs = requiredTimestamp(cleanup.completedAtMs, "verifier.cleanup.completedAtMs");
  if (
    cleanup.outcome !== "completed" ||
    cleanupIdentity !== containerId ||
    cleanupCompletedAtMs < verifierStartedAtMs ||
    cleanupCompletedAtMs > verifierEndedAtMs
  ) {
    invalidReceipt("Alpha parity receipt verifier cleanup was not observed for this exact container.");
  }

  const receiptFingerprint = requiredHash(value.receiptFingerprint, "receiptFingerprint");
  const expectedFingerprint = hashOmegaAgentCompositionJson({
    protocol: value.protocol,
    release: value.release,
    composition: value.composition,
    run: value.run,
    verifier: value.verifier
  });
  if (receiptFingerprint !== expectedFingerprint) {
    invalidReceipt(`Alpha parity receipt fingerprint is invalid for ${runId}/${taskId}/${taskAttemptId}/${attemptId}.`);
  }
}

function assertExecutionAttestationStructure(value: AlphaParityExecutionAttestation): void {
  if (!Object.isFrozen(value) || !hasOnlyKeys(value, [
    "protocol",
    "executionFingerprint",
    "release",
    "composition",
    "run",
    "verifier"
  ])) {
    invalidReceipt("Alpha parity execution attestation must be an immutable exact record.");
  }
  const symbols = Object.getOwnPropertySymbols(value);
  if (
    symbols.length !== 1 ||
    symbols[0] !== ALPHA_PARITY_EXECUTION_ATTESTATION_BRAND ||
    value[ALPHA_PARITY_EXECUTION_ATTESTATION_BRAND] !== true
  ) {
    invalidReceipt("Alpha parity execution attestation is missing its runtime issuer brand.");
  }
  if (value.protocol !== OMEGA_ALPHA_PARITY_EXECUTION_ATTESTATION_PROTOCOL) {
    invalidReceipt("Alpha parity execution attestation protocol is invalid.");
  }

  const release = requireRecord(value.release, "release");
  if (!Object.isFrozen(release) || !hasOnlyKeys(release, [
    "protocol",
    "target",
    "attemptId",
    "taskId",
    "taskBindingSha256"
  ])) {
    invalidReceipt("Alpha parity execution attestation release attempt is invalid.");
  }
  if (
    release.protocol !== OMEGA_ALPHA_PARITY_RELEASE_ATTEMPT_PROTOCOL ||
    (release.target !== "terminal-bench-v2" && release.target !== "smoke")
  ) {
    invalidReceipt("Alpha parity execution attestation release target is invalid.");
  }
  requiredResourceId(release.attemptId, "release.attemptId");
  const releaseTaskId = requiredResourceId(release.taskId, "release.taskId");
  requiredHash(release.taskBindingSha256, "release.taskBindingSha256");

  const composition = cloneCompositionReference(value.composition);
  if (!deepFrozen(value.composition) || !deepEqual(value.composition, composition)) {
    invalidReceipt("Alpha parity execution attestation composition must be immutable and canonical.");
  }

  const run = requireRecord(value.run, "run");
  if (!Object.isFrozen(run) || !hasOnlyKeys(run, [
    "runId",
    "taskId",
    "taskAttemptId",
    "startedAtMs",
    "endedAtMs",
    "outcome"
  ])) {
    invalidReceipt("Alpha parity execution attestation run record is invalid.");
  }
  const runId = requiredResourceId(run.runId, "run.runId");
  const taskId = requiredResourceId(run.taskId, "run.taskId");
  const taskAttemptId = requiredResourceId(run.taskAttemptId, "run.taskAttemptId");
  const runStartedAtMs = requiredTimestamp(run.startedAtMs, "run.startedAtMs");
  const runEndedAtMs = requiredTimestamp(run.endedAtMs, "run.endedAtMs");
  if (
    run.outcome !== "completed" ||
    runStartedAtMs > runEndedAtMs ||
    taskId !== releaseTaskId ||
    (release.target === "smoke" && taskId !== "executed-cat")
  ) {
    invalidReceipt("Alpha parity execution attestation run identity or timing is invalid.");
  }

  const verifier = requireRecord(value.verifier, "verifier");
  if (!Object.isFrozen(verifier) || !hasOnlyKeys(verifier, [
    "attemptId",
    "isolation",
    "startedAtMs",
    "endedAtMs",
    "outcome",
    "result",
    "operations",
    "cleanup"
  ])) {
    invalidReceipt("Alpha parity execution attestation verifier record is invalid.");
  }
  const attemptId = requiredResourceId(verifier.attemptId, "verifier.attemptId");
  const verifierStartedAtMs = requiredTimestamp(verifier.startedAtMs, "verifier.startedAtMs");
  const verifierEndedAtMs = requiredTimestamp(verifier.endedAtMs, "verifier.endedAtMs");
  if (
    verifier.outcome !== "completed" ||
    verifierStartedAtMs < runStartedAtMs ||
    verifierStartedAtMs > verifierEndedAtMs ||
    verifierEndedAtMs > runEndedAtMs
  ) {
    invalidReceipt("Alpha parity execution attestation verifier outcome or timing is invalid.");
  }

  const isolation = requireRecord(verifier.isolation, "verifier.isolation");
  if (!Object.isFrozen(isolation) || !hasOnlyKeys(isolation, [
    "implementationId",
    "imageId",
    "containerId",
    "attemptNonce",
    "containerNonce",
    "labels",
    "workspaceBindHash"
  ])) {
    invalidReceipt("Alpha parity execution attestation verifier isolation identity is invalid.");
  }
  const implementationId = requiredResourceId(
    isolation.implementationId,
    "verifier.isolation.implementationId"
  );
  const imageId = isolation.imageId;
  const containerId = isolation.containerId;
  if (
    typeof imageId !== "string" ||
    !IMAGE_DIGEST_PATTERN.test(imageId) ||
    typeof containerId !== "string" ||
    !CONTAINER_ID_PATTERN.test(containerId)
  ) {
    invalidReceipt("Alpha parity execution attestation verifier Docker identity is invalid.");
  }
  const attemptNonce = requiredResourceId(isolation.attemptNonce, "verifier.isolation.attemptNonce");
  const containerNonce = requiredResourceId(isolation.containerNonce, "verifier.isolation.containerNonce");
  let canonicalLabels: Readonly<Record<string, string>>;
  try {
    canonicalLabels = validateObservedDockerLabels(
      isolation.labels as Readonly<Record<string, string>>,
      attemptNonce,
      containerNonce
    );
  } catch (error) {
    invalidReceipt(error instanceof Error ? error.message : "Alpha parity execution attestation labels are invalid.");
  }
  if (!Object.isFrozen(isolation.labels) || !deepEqual(isolation.labels, canonicalLabels!)) {
    invalidReceipt("Alpha parity execution attestation verifier labels must be immutable and canonical.");
  }
  if (
    typeof isolation.workspaceBindHash !== "string" ||
    !BIND_HASH_PATTERN.test(isolation.workspaceBindHash) ||
    implementationId !== composition.executedVerification.verifierImplementationId
  ) {
    invalidReceipt("Alpha parity execution attestation verifier isolation does not match composition.");
  }

  const result = requireRecord(verifier.result, "verifier.result");
  if (!Object.isFrozen(result) || !hasOnlyKeys(result, [
    "status",
    "withheldReason",
    "requirementEvidence",
    "requirementEvidenceHash"
  ])) {
    invalidReceipt("Alpha parity execution attestation verifier result is invalid.");
  }
  if (result.status !== "unverified" || !Array.isArray(result.requirementEvidence)) {
    invalidReceipt("Alpha parity execution attestation must remain explicitly unverified.");
  }
  if (!Object.isFrozen(result.requirementEvidence)) {
    invalidReceipt("Alpha parity execution attestation requirement evidence must be immutable.");
  }
  const evidence: AlphaParityExecutionRequirementEvidence[] = [];
  for (const item of result.requirementEvidence) {
    const parsed = parseExecutionRequirementEvidence(item);
    if (parsed === undefined || !Object.isFrozen(item)) {
      invalidReceipt("Alpha parity execution attestation contains invalid requirement evidence.");
    }
    evidence.push(parsed);
  }
  if (evidence.length > 0 && evidence.every((item) => item.status === "verified")) {
    invalidReceipt("Alpha parity execution attestation cannot replace a strict verified receipt.");
  }
  if (result.withheldReason !== executionWithheldReasonForEvidence(evidence)) {
    invalidReceipt("Alpha parity execution attestation withheld reason does not match its evidence.");
  }
  const evidenceHash = requiredHash(
    result.requirementEvidenceHash,
    "verifier.result.requirementEvidenceHash"
  );
  if (evidenceHash !== hashOmegaAgentCompositionJson(evidence)) {
    invalidReceipt("Alpha parity execution attestation requirement evidence hash is invalid.");
  }

  const operations = requireRecord(verifier.operations, "verifier.operations");
  if (!Object.isFrozen(operations) || !hasOnlyKeys(operations, ["count", "commandCount", "failedCount"])) {
    invalidReceipt("Alpha parity execution attestation verifier operation summary is invalid.");
  }
  const operationCount = requiredPositiveInteger(operations.count, "verifier.operations.count");
  const commandCount = requiredNonNegativeInteger(operations.commandCount, "verifier.operations.commandCount");
  const failedCount = requiredNonNegativeInteger(operations.failedCount, "verifier.operations.failedCount");
  if (commandCount > operationCount || failedCount > operationCount) {
    invalidReceipt("Alpha parity execution attestation verifier operation summary is inconsistent.");
  }

  const cleanup = requireRecord(verifier.cleanup, "verifier.cleanup");
  if (!Object.isFrozen(cleanup) || !hasOnlyKeys(cleanup, ["identity", "completedAtMs", "outcome"])) {
    invalidReceipt("Alpha parity execution attestation verifier cleanup is invalid.");
  }
  const cleanupIdentity = requiredResourceId(cleanup.identity, "verifier.cleanup.identity");
  const cleanupCompletedAtMs = requiredTimestamp(cleanup.completedAtMs, "verifier.cleanup.completedAtMs");
  if (
    cleanup.outcome !== "completed" ||
    cleanupIdentity !== containerId ||
    cleanupCompletedAtMs < verifierStartedAtMs ||
    cleanupCompletedAtMs > verifierEndedAtMs
  ) {
    invalidReceipt("Alpha parity execution attestation verifier cleanup was not observed for this exact container.");
  }

  const executionFingerprint = requiredHash(value.executionFingerprint, "executionFingerprint");
  const expectedFingerprint = hashOmegaAgentCompositionJson({
    protocol: value.protocol,
    release: value.release,
    composition: value.composition,
    run: value.run,
    verifier: value.verifier
  });
  if (executionFingerprint !== expectedFingerprint) {
    invalidReceipt(`Alpha parity execution attestation fingerprint is invalid for ${runId}/${taskId}/${taskAttemptId}/${attemptId}.`);
  }
}

function receiptArchive(receipt: AlphaParityReceipt): object {
  return {
    protocol: receipt.protocol,
    receiptFingerprint: receipt.receiptFingerprint,
    release: receipt.release,
    composition: receipt.composition,
    run: receipt.run,
    verifier: receipt.verifier
  };
}

function executionAttestationArchive(attestation: AlphaParityExecutionAttestation): object {
  return {
    protocol: attestation.protocol,
    executionFingerprint: attestation.executionFingerprint,
    release: attestation.release,
    composition: attestation.composition,
    run: attestation.run,
    verifier: attestation.verifier
  };
}

function officialGraderHandoffArchive(handoff: AlphaParityOfficialGraderHandoff): object {
  return {
    protocol: handoff.protocol,
    handoffFingerprint: handoff.handoffFingerprint,
    release: handoff.release,
    composition: handoff.composition,
    run: handoff.run,
    deferral: handoff.deferral,
    officialGrader: handoff.officialGrader
  };
}

function releaseAttemptState(attempt: AlphaParityReleaseAttempt): AlphaParityReleaseAttemptState {
  if (
    attempt === null ||
    typeof attempt !== "object" ||
    attempt[ALPHA_PARITY_RELEASE_ATTEMPT_BRAND] !== true
  ) {
    throw new TypeError("alpha parity release attempt must be a runtime-issued capability");
  }
  const state = releaseAttemptStates.get(attempt);
  if (state === undefined) {
    throw new TypeError("alpha parity release attempt must be a runtime-issued capability");
  }
  return state;
}

function requiredResourceId(value: unknown, field: string): string {
  if (!isResourceId(value)) {
    throw new Error(`alpha parity verifier requires a concrete ${field}`);
  }
  return value;
}

function isResourceId(value: unknown): value is string {
  return typeof value === "string" && RESOURCE_ID_PATTERN.test(value);
}

function requiredHash(value: unknown, field: string): OmegaAgentCompositionHash {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`alpha parity receipt requires a lowercase SHA-256 ${field}`);
  }
  return value;
}

function requiredTimestamp(value: unknown, field: string): number {
  if (!isNonNegativeSafeInteger(value)) {
    invalidReceipt(`Alpha parity receipt requires a non-negative integer ${field}.`);
  }
  return value;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function requiredPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    invalidReceipt(`Alpha parity receipt requires a positive integer ${field}.`);
  }
  return value;
}

function requiredNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalidReceipt(`Alpha parity receipt requires a non-negative integer ${field}.`);
  }
  return value;
}

function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return arraysEqual(Object.keys(value).sort(), [...keys].sort());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) invalidReceipt(`Alpha parity receipt requires object ${field}.`);
  return value;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function deepEqual(left: unknown, right: unknown): boolean {
  return canonicalizeOmegaAgentCompositionJson(left) === canonicalizeOmegaAgentCompositionJson(right);
}

function deepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deepFrozen);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function invalidReceipt(message: string): never {
  throw new AlphaParityReceiptValidationError("invalid_receipt", message);
}

function last<T>(values: readonly T[]): T | undefined {
  return values.length === 0 ? undefined : values[values.length - 1];
}

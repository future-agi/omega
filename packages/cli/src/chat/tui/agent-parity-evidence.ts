import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import {
  alphaParityExecutionAttestationToJson,
  alphaParityReceiptToJson,
  assertAlphaParityExecutionAttestation,
  assertAlphaParityReceipt,
  type AgentTaskResult,
} from "@omega/agent-harness/agent";
import {
  canonicalTuiReleaseRuntimeJson,
  createTuiReleaseRuntimeEvidence,
  sha256TuiReleaseRuntimeJson,
  tuiReleaseRuntimeEvidenceValidationFailureCode,
  validateTuiReleaseRuntimeEvidence,
} from "./release-runtime-evidence.js";
import {
  TUI_DIRECT_PROVIDER_OPERATIONS_PROTOCOL,
  isPromotionalTuiProviderOperation,
  isTuiReleaseRuntimeObservationBoundToExecutionAttestation,
  isTuiReleaseRuntimeObservationBoundToReceipt,
  isTrustedTuiReleaseRuntimeObservation,
  type TuiDirectProviderOperationReceipt,
  type TuiReleaseRuntimeObservation,
} from "./release-runtime-observation.js";

export const TUI_AGENT_PARITY_EVIDENCE_ENV = "OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT" as const;

/** Runtime properties that are not inferable from a physical model operation. */
export interface TuiAgentParityRuntimeIdentity {
  readonly hardIsolationProven: boolean;
  readonly providerOperationDeadline: "none" | "300000ms";
  readonly terminalToolTimeoutMs: 0 | 60_000;
  readonly runtimeTurnMode: "explicit-unbounded" | "numeric-sentinel";
}

export type TuiAgentParityEvidenceWriteFailureCode =
  | "output_path_missing"
  | "runtime_observation_untrusted"
  | "provider_operation_sequence_invalid"
  | "completion_evidence_invalid"
  | "parity_receipt_invalid"
  | "parity_receipt_release_binding_invalid"
  | "parity_receipt_observation_unbound"
  | "execution_attestation_invalid"
  | "execution_attestation_release_binding_invalid"
  | "execution_attestation_observation_unbound"
  | "promotional_provider_operation_missing"
  | "runtime_identity_invalid"
  | "oauth_account_binding_missing"
  | "provider_operation_role_conflict"
  | "model_turn_binding_missing"
  | "model_turn_binding_conflict"
  | "model_turn_binding_duplicate"
  | "model_turn_runtime_run_conflict"
  | "canonical_runtime_evidence_invalid"
  | "runtime_evidence_write_failed";

export type TuiAgentParityEvidenceWriteResult =
  | { readonly written: true }
  | {
    readonly written: false;
    readonly failureCode: TuiAgentParityEvidenceWriteFailureCode;
  };

function evidenceWriteFailure(
  failureCode: TuiAgentParityEvidenceWriteFailureCode,
): TuiAgentParityEvidenceWriteResult {
  return Object.freeze({ written: false, failureCode });
}

const MAX_ROUTING_ID_CHARS = 256;
const REDACTED_OAUTH_ACCOUNT_BINDING = /^sha256:[0-9a-f]{64}$/u;

function writeExclusiveRuntimeEvidence(target: string, bytes: Buffer): void {
  const parent = path.dirname(target);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentInfo = lstatSync(parent);
  if (
    !parentInfo.isDirectory()
    || parentInfo.isSymbolicLink()
    || realpathSync(parent) !== parent
    || (typeof process.getuid === "function" && parentInfo.uid !== process.getuid())
    || (parentInfo.mode & 0o022) !== 0
  ) {
    throw new Error("runtime evidence parent is replaceable or not owner-controlled");
  }
  if (!Number.isInteger(constants.O_NOFOLLOW) || constants.O_NOFOLLOW === 0) {
    throw new Error("runtime evidence requires O_NOFOLLOW support");
  }

  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
    }
    fchmodSync(descriptor, 0o600);
    fsyncSync(descriptor);
    const opened = fstatSync(descriptor);
    const linked = lstatSync(target);
    if (
      !opened.isFile()
      || linked.isSymbolicLink()
      || opened.dev !== linked.dev
      || opened.ino !== linked.ino
      || opened.size !== bytes.length
    ) {
      throw new Error("runtime evidence identity changed while writing");
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function isSafeRoutingId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ROUTING_ID_CHARS &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function exactReleaseOperationRoute(operation: TuiDirectProviderOperationReceipt): boolean {
  const route = operation.configured;
  return operation.physicalProviderId === "gpt-5.6-terra"
    && isSafeRoutingId(operation.physicalProviderId)
    && isSafeRoutingId(route.backend)
    && isSafeRoutingId(route.provider)
    && isSafeRoutingId(route.providerId)
    && isSafeRoutingId(route.model)
    && route.backend === "openai"
    && route.provider === "openai"
    && route.providerId === "gpt-5.6-terra"
    && route.model === "gpt-5.6-terra"
    && route.authMode === "oauth"
    && REDACTED_OAUTH_ACCOUNT_BINDING.test(route.oauthAccountBinding ?? "")
    && route.reasoningEffort === "xhigh";
}

function validDirectProviderOperationSequence(
  observation: TuiReleaseRuntimeObservation,
): boolean {
  const operations = observation.providerOperations;
  if (
    observation.benchmarkTrials !== 1
    || operations.protocol !== TUI_DIRECT_PROVIDER_OPERATIONS_PROTOCOL
    || operations.attemptCount !== operations.attempts.length
    || operations.successfulAttemptCount !== operations.attempts.filter((attempt) => attempt.outcome.status === "success").length
    || operations.promotionalSuccessfulAttemptCount !== operations.attempts.filter(isPromotionalTuiProviderOperation).length
  ) {
    return false;
  }
  return operations.attempts.every((attempt, index) => {
    const failureShape = attempt.outcome.status === "failure"
      ? typeof attempt.outcome.failureClass === "string"
      : attempt.outcome.failureClass === undefined;
    return attempt.attemptIndex === index + 1
      && attempt.benchmarkTrialIndex === 1
      && Number.isInteger(attempt.startedMonotonicMs)
      && Number.isInteger(attempt.endedMonotonicMs)
      && Number.isInteger(attempt.durationMs)
      && attempt.startedMonotonicMs >= 0
      && attempt.endedMonotonicMs >= attempt.startedMonotonicMs
      && attempt.durationMs === attempt.endedMonotonicMs - attempt.startedMonotonicMs
      && typeof attempt.outcome.modelVisibleOutput === "boolean"
      && failureShape
      && attempt.testOnly === false
      && exactReleaseOperationRoute(attempt);
  });
}

/**
 * Emit only the safe, exact parity proof consumed by the live PTY release gate. Provider identity
 * comes from direct physical-operation receipts captured by the controller-owned ledger. A caller-
 * supplied object, injected transport, failed operation, or config-only route leaves no proof file.
 */
export interface WriteTuiAgentParityEvidenceOptions {
  /**
   * The completed harness result is the only source accepted for release parity evidence. Its
   * archive is intentionally one-way: a JSON object cannot be supplied here or revived into a
   * live receipt.
   */
  readonly taskResult: Pick<
    AgentTaskResult,
    "status" | "alphaParityReceipt" | "alphaParityExecutionAttestation"
  >;
  readonly runtime: TuiAgentParityRuntimeIdentity;
  readonly observation: TuiReleaseRuntimeObservation;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Write the canonical artifact or return a bounded, non-secret failure code. The diagnostic never
 * includes provider errors, paths, receipt fields, or archive bytes.
 */
export function writeTuiAgentParityEvidenceResult(
  options: WriteTuiAgentParityEvidenceOptions,
): TuiAgentParityEvidenceWriteResult {
  const output = options.env?.[TUI_AGENT_PARITY_EVIDENCE_ENV]?.trim();
  if (output === undefined || output.length === 0) return evidenceWriteFailure("output_path_missing");
  if (!isTrustedTuiReleaseRuntimeObservation(options.observation)) {
    return evidenceWriteFailure("runtime_observation_untrusted");
  }
  if (!validDirectProviderOperationSequence(options.observation)) {
    return evidenceWriteFailure("provider_operation_sequence_invalid");
  }

  const { alphaParityReceipt: receipt, alphaParityExecutionAttestation: attestation } = options.taskResult;
  if (
    options.taskResult.status !== "completed"
    || (receipt === undefined && attestation === undefined)
    || (receipt !== undefined && attestation !== undefined)
  ) {
    return evidenceWriteFailure("completion_evidence_invalid");
  }

  let completionEvidence:
    | {
      readonly agentParity: {
        readonly receiptProtocol: string;
        readonly receiptFingerprint: string;
        readonly profileId: string;
        readonly compositionFingerprint: string;
        readonly archiveSha256: string;
        readonly successfulAgentTaskRuns: 1;
        readonly archive: unknown;
      };
    }
    | {
      readonly agentExecutionAttestation: unknown;
    };
  if (receipt !== undefined) {
    let receiptArchive: unknown;
    try {
      // This rejects copied, cast, deserialized, and caller-constructed lookalikes before the gate
      // ever sees an archive. `alphaParityReceiptToJson` repeats the assertion at the archive edge.
      assertAlphaParityReceipt(receipt);
      receiptArchive = JSON.parse(alphaParityReceiptToJson(receipt)) as unknown;
    } catch {
      return evidenceWriteFailure("parity_receipt_invalid");
    }
    if (
      receipt.release.target !== "terminal-bench-v2"
      || receipt.run.taskId !== receipt.release.taskId
      || !/^[0-9a-f]{64}$/u.test(receipt.release.taskBindingSha256)
    ) {
      return evidenceWriteFailure("parity_receipt_release_binding_invalid");
    }
    if (!isTuiReleaseRuntimeObservationBoundToReceipt(options.observation, receipt)) {
      return evidenceWriteFailure("parity_receipt_observation_unbound");
    }
    completionEvidence = {
      agentParity: {
        receiptProtocol: receipt.protocol,
        receiptFingerprint: receipt.receiptFingerprint,
        profileId: receipt.composition.profileId,
        compositionFingerprint: receipt.composition.compositionFingerprint,
        archiveSha256: sha256TuiReleaseRuntimeJson(receiptArchive),
        successfulAgentTaskRuns: 1,
        archive: receiptArchive,
      },
    };
  } else {
    let attestationArchive: unknown;
    try {
      // An execution attestation proves isolated execution only. It is intentionally serialized
      // under its own root and cannot be read as a v4 verified-parity receipt.
      assertAlphaParityExecutionAttestation(attestation);
      attestationArchive = JSON.parse(alphaParityExecutionAttestationToJson(attestation)) as unknown;
    } catch {
      return evidenceWriteFailure("execution_attestation_invalid");
    }
    if (
      attestation.release.target !== "terminal-bench-v2"
      || attestation.run.taskId !== attestation.release.taskId
      || !/^[0-9a-f]{64}$/u.test(attestation.release.taskBindingSha256)
    ) {
      return evidenceWriteFailure("execution_attestation_release_binding_invalid");
    }
    if (!isTuiReleaseRuntimeObservationBoundToExecutionAttestation(options.observation, attestation)) {
      return evidenceWriteFailure("execution_attestation_observation_unbound");
    }
    completionEvidence = {
      agentExecutionAttestation: attestationArchive,
    };
  }

  const { runtime, observation } = options;
  const successfulOperation = observation.providerOperations.attempts.find(isPromotionalTuiProviderOperation);
  if (successfulOperation === undefined) {
    return evidenceWriteFailure("promotional_provider_operation_missing");
  }
  if (
    runtime.hardIsolationProven !== true
    || runtime.providerOperationDeadline !== "none"
    || runtime.terminalToolTimeoutMs !== 0
    || runtime.runtimeTurnMode !== "explicit-unbounded"
  ) {
    return evidenceWriteFailure("runtime_identity_invalid");
  }

  const route = successfulOperation.configured;
  if (route.oauthAccountBinding === undefined) return evidenceWriteFailure("oauth_account_binding_missing");
  const target = path.resolve(output);
  let evidence: ReturnType<typeof createTuiReleaseRuntimeEvidence>;
  try {
    // The post-run artifact is the ABI batch-drive and the gate validate directly. Aggregates are
    // derived by the shared serializer from controller-owned direct receipts, never copied from a
    // fixture or caller-provided summary.
    evidence = createTuiReleaseRuntimeEvidence({
      origin: "live-runtime-produced",
      runtime: {
        releaseGate: true,
        turns: { unbounded: true, maxTurns: null },
        controller: { progressWatchdog: "none", continuationCap: "none" },
        provider: {
          backend: route.backend,
          provider: route.provider,
          providerId: route.providerId,
          model: route.model,
          reasoningEffort: route.reasoningEffort,
          authMode: route.authMode,
          oauthAccountBinding: route.oauthAccountBinding,
        },
        terminalTools: { defaultTimeoutMs: 0, unbounded: true, hardIsolationProven: true },
      },
      observation,
      ...completionEvidence,
    });
    validateTuiReleaseRuntimeEvidence(evidence, {
      origin: "live-runtime-produced",
      expectedRoute: route,
    });
  } catch (error) {
    const validationCode = tuiReleaseRuntimeEvidenceValidationFailureCode(error);
    if (
      validationCode === "provider_operation_role_conflict" ||
      validationCode === "model_turn_binding_missing" ||
      validationCode === "model_turn_binding_conflict" ||
      validationCode === "model_turn_binding_duplicate" ||
      validationCode === "model_turn_runtime_run_conflict"
    ) {
      return evidenceWriteFailure(validationCode);
    }
    return evidenceWriteFailure("canonical_runtime_evidence_invalid");
  }
  try {
    // A release task has one benchmark trial and one final evidence artifact. Refuse replacement
    // rather than letting a later controller/finalizer overwrite the direct-receipt ledger.
    writeExclusiveRuntimeEvidence(
      target,
      Buffer.from(`${canonicalTuiReleaseRuntimeJson(evidence)}\n`, "utf8"),
    );
  } catch {
    return evidenceWriteFailure("runtime_evidence_write_failed");
  }
  return Object.freeze({ written: true });
}

/** Preserve the established boolean API for non-release callers. */
export function writeTuiAgentParityEvidence(
  options: WriteTuiAgentParityEvidenceOptions,
): boolean {
  return writeTuiAgentParityEvidenceResult(options).written;
}

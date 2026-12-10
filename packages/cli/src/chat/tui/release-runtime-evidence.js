import { createHash } from "node:crypto";

/**
 * Canonical producer-to-gate ABI for the Terminal-Bench TUI release path.
 *
 * This is deliberately plain ESM JavaScript: the compiled CLI imports the emitted copy while the
 * PTY batch/gate imports this source module. Keeping the serializer, digest projections, and
 * validator here prevents the two processes from silently growing separate receipt shapes.
 */
export const TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL = "omega-tui-release-runtime-evidence/v4";
export const TUI_RELEASE_RUNTIME_CONFIG_WITNESS_KIND =
  "omega-terminal-bench-release-runtime-limits/v1";
export const TUI_RELEASE_RUNTIME_EVIDENCE_KIND =
  "omega-terminal-bench-release-active-route/v1";
export const TUI_RELEASE_RUNTIME_CONFIG_PHASE = "pre-run";
export const TUI_RELEASE_RUNTIME_EVIDENCE_PHASE = "post-run";
export const TUI_RELEASE_RUNTIME_PROVIDER_OPERATIONS_KIND =
  "omega-terminal-bench-runtime-provider-operations/v2";
export const TUI_RELEASE_RUNTIME_TOOL_OPERATIONS_KIND =
  "omega-terminal-bench-runtime-terminal-tool-operations/v1";
export const TUI_RELEASE_RUNTIME_OBSERVATIONS_KIND =
  "omega-terminal-bench-live-runtime-observations/v3";
export const TUI_RELEASE_STARTUP_DIAGNOSTIC_KIND =
  "omega-terminal-bench-release-tui-startup-diagnostic/v1";
export const TUI_RELEASE_STARTUP_DIAGNOSTIC_SUFFIX = ".startup-error.json";
export const TUI_RELEASE_TURN_DIAGNOSTIC_KIND =
  "omega-terminal-bench-release-tui-turn-diagnostic/v1";
export const TUI_RELEASE_TURN_DIAGNOSTIC_SUFFIX = ".turn-error.json";
export const TUI_DIRECT_PROVIDER_RECEIPT_DIGEST_PROTOCOL =
  "omega-tui-direct-provider-receipt-digest/v2";
export const TUI_DIRECT_TERMINAL_TOOL_RECEIPT_DIGEST_PROTOCOL =
  "omega-tui-direct-terminal-tool-receipt-digest/v1";

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const ACCOUNT_BINDING = /^sha256:[a-f0-9]{64}$/u;
const PROVIDER_FAILURE_CLASSES = new Set([
  "aborted",
  "authentication",
  "cancelled",
  "provider",
  "rate-limit",
  "timeout",
  "transport",
]);
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/u;
const CONTAINER_ID = /^[a-f0-9]{64}$/u;
const EXECUTED_VERIFIER_LABEL = "com.futureagi.omega.executed-verifier";
const EXECUTED_VERIFIER_ATTEMPT_LABEL = "com.futureagi.omega.executed-verifier-attempt";
const EXECUTED_VERIFIER_CONTAINER_LABEL = "com.futureagi.omega.executed-verifier-container";
const TUI_RELEASE_RECEIPT_BINDING_PROTOCOL = "omega-tui-release-receipt-binding/v2";
export const TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL =
  "omega-tui-release-execution-attestation-binding/v1";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Stable validation codes are deliberately narrower than validation messages. They can cross the
 * owner-only release diagnostic boundary without carrying task data, provider errors, or paths.
 */
export class TuiReleaseRuntimeEvidenceValidationError extends Error {
  constructor(code, message) {
    super(`Invalid ${TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL} artifact: ${message}`);
    this.name = "TuiReleaseRuntimeEvidenceValidationError";
    this.code = code;
  }
}

export function tuiReleaseRuntimeEvidenceValidationFailureCode(error) {
  return error instanceof TuiReleaseRuntimeEvidenceValidationError ? error.code : undefined;
}

function failure(message, code = "invalid_artifact") {
  throw new TuiReleaseRuntimeEvidenceValidationError(code, message);
}

function record(value, label) {
  if (!isRecord(value)) failure(`${label} must be an object`);
  return value;
}

function string(value, label) {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    failure(`${label} must be a non-empty trimmed string`);
  }
  return value;
}

function boolean(value, label) {
  if (typeof value !== "boolean") failure(`${label} must be boolean`);
  return value;
}

function integer(value, label, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum) {
    failure(`${label} must be an integer >= ${minimum}`);
  }
  return value;
}

function exactKeys(value, label, required, optional = []) {
  const found = Object.keys(record(value, label)).sort();
  const requiredKeys = [...required].sort();
  const allowed = new Set([...required, ...optional]);
  if (requiredKeys.some((key) => !found.includes(key)) || found.some((key) => !allowed.has(key))) {
    failure(`${label} contains an unexpected or missing field (found: ${found.join(",")}; expected: ${[...allowed].sort().join(",")})`);
  }
}

function optionalInteger(value, label, minimum = 0) {
  if (value === undefined) return undefined;
  return integer(value, label, minimum);
}

function safeRoute(route, label) {
  exactKeys(route, label, [
    "authMode",
    "backend",
    "model",
    "provider",
    "providerId",
    "reasoningEffort",
  ], ["oauthAccountBinding"]);
  const value = record(route, label);
  const normalized = {
    backend: string(value.backend, `${label}.backend`),
    provider: string(value.provider, `${label}.provider`),
    providerId: string(value.providerId, `${label}.providerId`),
    model: string(value.model, `${label}.model`),
    reasoningEffort: string(value.reasoningEffort, `${label}.reasoningEffort`),
    authMode: string(value.authMode, `${label}.authMode`),
    ...(value.oauthAccountBinding === undefined
      ? {}
      : { oauthAccountBinding: string(value.oauthAccountBinding, `${label}.oauthAccountBinding`) }),
  };
  if (normalized.authMode !== "oauth" && normalized.authMode !== "apiKey" && normalized.authMode !== "unknown") {
    failure(`${label}.authMode is unsupported`);
  }
  if (normalized.oauthAccountBinding !== undefined && !ACCOUNT_BINDING.test(normalized.oauthAccountBinding)) {
    failure(`${label}.oauthAccountBinding must be a redacted OAuth account binding`);
  }
  return normalized;
}

function normalizedProviderAttempt(value, label) {
  const operation = record(value, label);
  exactKeys(operation, label, [
    "attemptIndex",
    "attemptInOperation",
    "benchmarkTrialIndex",
    "configured",
    "durationMs",
    "endedMonotonicMs",
    "operation",
    "operationIndex",
    "outcome",
    "physicalProviderId",
    "protocol",
    "role",
    "runtimeRunIndex",
    "startedMonotonicMs",
    "testOnly",
  ], ["modelTurnIndex"]);
  const outcome = record(operation.outcome, `${label}.outcome`);
  const outcomeStatus = string(outcome.status, `${label}.outcome.status`);
  exactKeys(outcome, `${label}.outcome`, ["modelVisibleOutput", "status"], outcomeStatus === "failure" ? ["failureClass"] : []);
  if (outcomeStatus !== "success" && outcomeStatus !== "failure") {
    failure(`${label}.outcome.status must be success or failure`);
  }
  if (outcomeStatus === "failure" && !PROVIDER_FAILURE_CLASSES.has(string(outcome.failureClass, `${label}.outcome.failureClass`))) {
    failure(`${label}.outcome.failureClass is unsupported`);
  }
  const startedMonotonicMs = integer(operation.startedMonotonicMs, `${label}.startedMonotonicMs`);
  const endedMonotonicMs = integer(operation.endedMonotonicMs, `${label}.endedMonotonicMs`);
  const durationMs = integer(operation.durationMs, `${label}.durationMs`);
  if (endedMonotonicMs < startedMonotonicMs || durationMs !== endedMonotonicMs - startedMonotonicMs) {
    failure(`${label} has inconsistent monotonic duration`);
  }
  const normalized = {
    protocol: string(operation.protocol, `${label}.protocol`),
    operationIndex: integer(operation.operationIndex, `${label}.operationIndex`, 1),
    attemptIndex: integer(operation.attemptIndex, `${label}.attemptIndex`, 1),
    attemptInOperation: integer(operation.attemptInOperation, `${label}.attemptInOperation`, 1),
    benchmarkTrialIndex: integer(operation.benchmarkTrialIndex, `${label}.benchmarkTrialIndex`, 1),
    runtimeRunIndex: integer(operation.runtimeRunIndex, `${label}.runtimeRunIndex`, 1),
    role: string(operation.role, `${label}.role`),
    ...(operation.modelTurnIndex === undefined
      ? {}
      : { modelTurnIndex: optionalInteger(operation.modelTurnIndex, `${label}.modelTurnIndex`, 1) }),
    operation: string(operation.operation, `${label}.operation`),
    physicalProviderId: string(operation.physicalProviderId, `${label}.physicalProviderId`),
    configured: safeRoute(operation.configured, `${label}.configured`),
    startedMonotonicMs,
    endedMonotonicMs,
    durationMs,
    outcome: {
      status: outcomeStatus,
      ...(outcomeStatus === "failure" ? { failureClass: outcome.failureClass } : {}),
      modelVisibleOutput: boolean(outcome.modelVisibleOutput, `${label}.outcome.modelVisibleOutput`),
    },
    testOnly: boolean(operation.testOnly, `${label}.testOnly`),
  };
  if (normalized.protocol !== "omega-tui-direct-provider-operation/v2") {
    failure(`${label}.protocol is unsupported`);
  }
  if (normalized.role !== "main-turn" && normalized.role !== "organ") {
    failure(`${label}.role must be main-turn or organ`);
  }
  if (normalized.operation !== "generate" && normalized.operation !== "stream") {
    failure(`${label}.operation must be generate or stream`);
  }
  return normalized;
}

function normalizedTerminalToolOperation(value, label) {
  const operation = record(value, label);
  exactKeys(operation, label, [
    "durationMs",
    "endedMonotonicMs",
    "operationIndex",
    "outcome",
    "protocol",
    "runtimeRunIndex",
    "startedMonotonicMs",
    "testOnly",
    "toolCallIdSha256",
    "toolName",
  ], ["modelTurnIndex"]);
  const startedMonotonicMs = integer(operation.startedMonotonicMs, `${label}.startedMonotonicMs`);
  const endedMonotonicMs = integer(operation.endedMonotonicMs, `${label}.endedMonotonicMs`);
  const durationMs = integer(operation.durationMs, `${label}.durationMs`);
  if (endedMonotonicMs < startedMonotonicMs || durationMs !== endedMonotonicMs - startedMonotonicMs) {
    failure(`${label} has inconsistent monotonic duration`);
  }
  const outcome = string(operation.outcome, `${label}.outcome`);
  if (outcome !== "success" && outcome !== "failure") {
    failure(`${label}.outcome must be success or failure`);
  }
  const toolCallIdSha256 = string(operation.toolCallIdSha256, `${label}.toolCallIdSha256`);
  if (!SHA256_HEX.test(toolCallIdSha256)) failure(`${label}.toolCallIdSha256 must be SHA-256`);
  const normalized = {
    protocol: string(operation.protocol, `${label}.protocol`),
    operationIndex: integer(operation.operationIndex, `${label}.operationIndex`, 1),
    runtimeRunIndex: integer(operation.runtimeRunIndex, `${label}.runtimeRunIndex`, 1),
    ...(operation.modelTurnIndex === undefined
      ? {}
      : { modelTurnIndex: optionalInteger(operation.modelTurnIndex, `${label}.modelTurnIndex`, 1) }),
    toolName: string(operation.toolName, `${label}.toolName`),
    toolCallIdSha256,
    startedMonotonicMs,
    endedMonotonicMs,
    durationMs,
    outcome,
    testOnly: boolean(operation.testOnly, `${label}.testOnly`),
  };
  if (normalized.protocol !== "omega-tui-direct-terminal-tool-operation/v1") {
    failure(`${label}.protocol is unsupported`);
  }
  return normalized;
}

/** Deterministic JSON used by direct receipt digests and gate comparisons. */
export function canonicalTuiReleaseRuntimeJson(value) {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical release runtime JSON rejects non-finite numbers.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalTuiReleaseRuntimeJson).join(",")}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value).sort().map((key) => {
      const child = value[key];
      if (child === undefined) throw new TypeError("Canonical release runtime JSON rejects undefined values.");
      return `${JSON.stringify(key)}:${canonicalTuiReleaseRuntimeJson(child)}`;
    });
    return `{${entries.join(",")}}`;
  }
  throw new TypeError("Canonical release runtime JSON accepts only JSON values.");
}

export function sha256TuiReleaseRuntimeJson(value) {
  return createHash("sha256").update(canonicalTuiReleaseRuntimeJson(value)).digest("hex");
}

export function directProviderOperationReceiptSha256(value) {
  const operation = normalizedProviderAttempt(value, "direct provider receipt");
  return sha256TuiReleaseRuntimeJson({
    protocol: TUI_DIRECT_PROVIDER_RECEIPT_DIGEST_PROTOCOL,
    receipt: operation,
  });
}

export function directTerminalToolOperationReceiptSha256(value) {
  const operation = normalizedTerminalToolOperation(value, "direct terminal tool receipt");
  return sha256TuiReleaseRuntimeJson({
    protocol: TUI_DIRECT_TERMINAL_TOOL_RECEIPT_DIGEST_PROTOCOL,
    receipt: operation,
  });
}

function runtimeConfiguration(runtime, label) {
  const value = record(runtime, label);
  exactKeys(value, label, ["controller", "provider", "releaseGate", "terminalTools", "turns"]);
  const turns = record(value.turns, `${label}.turns`);
  exactKeys(turns, `${label}.turns`, ["maxTurns", "unbounded"]);
  const controller = record(value.controller, `${label}.controller`);
  exactKeys(controller, `${label}.controller`, ["continuationCap", "progressWatchdog"]);
  const terminalTools = record(value.terminalTools, `${label}.terminalTools`);
  exactKeys(terminalTools, `${label}.terminalTools`, ["defaultTimeoutMs", "hardIsolationProven", "unbounded"]);
  const provider = safeRoute(value.provider, `${label}.provider`);
  if (
    boolean(value.releaseGate, `${label}.releaseGate`) !== true ||
    boolean(turns.unbounded, `${label}.turns.unbounded`) !== true ||
    turns.maxTurns !== null ||
    string(controller.progressWatchdog, `${label}.controller.progressWatchdog`) !== "none" ||
    string(controller.continuationCap, `${label}.controller.continuationCap`) !== "none" ||
    integer(terminalTools.defaultTimeoutMs, `${label}.terminalTools.defaultTimeoutMs`) !== 0 ||
    boolean(terminalTools.unbounded, `${label}.terminalTools.unbounded`) !== true ||
    boolean(terminalTools.hardIsolationProven, `${label}.terminalTools.hardIsolationProven`) !== true ||
    provider.backend !== "openai" ||
    provider.provider !== "openai" ||
    provider.providerId !== "gpt-5.6-terra" ||
    provider.model !== "gpt-5.6-terra" ||
    provider.reasoningEffort !== "xhigh" ||
    provider.authMode !== "oauth" ||
    provider.oauthAccountBinding === undefined
  ) {
    failure(`${label} does not prove the release no-limits runtime configuration`);
  }
  return {
    releaseGate: true,
    turns: { unbounded: true, maxTurns: null },
    controller: { progressWatchdog: "none", continuationCap: "none" },
    provider,
    terminalTools: { defaultTimeoutMs: 0, unbounded: true, hardIsolationProven: true },
  };
}

function expectedRoute(route, options) {
  const expected = options?.expectedRoute;
  if (expected === undefined) return;
  for (const key of ["backend", "provider", "providerId", "model", "reasoningEffort", "authMode"]) {
    if (expected[key] !== undefined && route[key] !== expected[key]) {
      failure(`runtime provider route ${key} does not match the gate-bound route`);
    }
  }
  const accountBindingSha256 = options?.accountBindingSha256;
  if (accountBindingSha256 !== undefined && route.oauthAccountBinding !== `sha256:${accountBindingSha256}`) {
    failure("runtime provider route does not match the gate-bound OAuth account hash");
  }
}

/** Build the pre-provider construction witness. It deliberately has no observations or operation ledger. */
export function createTuiReleaseRuntimeConfigWitness(input) {
  const runtime = runtimeConfiguration(input.runtime, "runtime config witness.runtime");
  return {
    protocol: TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL,
    kind: TUI_RELEASE_RUNTIME_CONFIG_WITNESS_KIND,
    phase: TUI_RELEASE_RUNTIME_CONFIG_PHASE,
    source: "constructed-runtime",
    runtime,
  };
}

export function validateTuiReleaseRuntimeConfigWitness(value, options = {}) {
  const artifact = record(value, "runtime config witness");
  exactKeys(artifact, "runtime config witness", ["kind", "phase", "protocol", "runtime", "source"]);
  if (
    artifact.protocol !== TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL ||
    artifact.kind !== TUI_RELEASE_RUNTIME_CONFIG_WITNESS_KIND ||
    artifact.phase !== TUI_RELEASE_RUNTIME_CONFIG_PHASE ||
    artifact.source !== "constructed-runtime"
  ) {
    failure("runtime config witness protocol, kind, phase, or source is wrong");
  }
  const runtime = runtimeConfiguration(artifact.runtime, "runtime config witness.runtime");
  expectedRoute(runtime.provider, options);
  return {
    protocol: TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL,
    kind: TUI_RELEASE_RUNTIME_CONFIG_WITNESS_KIND,
    phase: TUI_RELEASE_RUNTIME_CONFIG_PHASE,
    source: "constructed-runtime",
    runtime,
  };
}

function providerEvidenceEntry(operation) {
  const { directRuntimeReceiptSha256: _ignoredDigest, ...directReceipt } = record(
    operation,
    "runtime provider operation",
  );
  const direct = normalizedProviderAttempt(directReceipt, "runtime provider operation");
  return {
    ...direct,
    directRuntimeReceiptSha256: directProviderOperationReceiptSha256(direct),
  };
}

function terminalToolEvidenceEntry(operation) {
  const { directRuntimeReceiptSha256: _ignoredDigest, ...directReceipt } = record(
    operation,
    "runtime terminal tool operation",
  );
  const direct = normalizedTerminalToolOperation(directReceipt, "runtime terminal tool operation");
  return {
    ...direct,
    directRuntimeReceiptSha256: directTerminalToolOperationReceiptSha256(direct),
  };
}

function normalizedParity(value) {
  const parity = record(value, "agent parity evidence");
  exactKeys(parity, "agent parity evidence", [
    "archive",
    "archiveSha256",
    "compositionFingerprint",
    "profileId",
    "receiptFingerprint",
    "receiptProtocol",
    "successfulAgentTaskRuns",
  ]);
  const archive = record(parity.archive, "agent parity evidence.archive");
  exactKeys(archive, "agent parity evidence.archive", [
    "composition",
    "protocol",
    "receiptFingerprint",
    "release",
    "run",
    "verifier",
  ]);
  const release = record(archive.release, "agent parity evidence.archive.release");
  exactKeys(release, "agent parity evidence.archive.release", [
    "attemptId",
    "protocol",
    "taskBindingSha256",
    "taskId",
    "target",
  ]);
  const composition = record(archive.composition, "agent parity evidence.archive.composition");
  exactKeys(composition, "agent parity evidence.archive.composition", [
    "compositionFingerprint",
    "executedVerification",
    "profileId",
    "protocol",
  ]);
  const executedVerification = record(
    composition.executedVerification,
    "agent parity evidence.archive.composition.executedVerification",
  );
  exactKeys(executedVerification, "agent parity evidence.archive.composition.executedVerification", [
    "isolationUnavailable",
    "verifierImplementationId",
  ]);
  const run = record(archive.run, "agent parity evidence.archive.run");
  exactKeys(run, "agent parity evidence.archive.run", [
    "endedAtMs",
    "outcome",
    "runId",
    "startedAtMs",
    "taskAttemptId",
    "taskId",
  ]);
  const verifier = record(archive.verifier, "agent parity evidence.archive.verifier");
  exactKeys(verifier, "agent parity evidence.archive.verifier", [
    "attemptId",
    "cleanup",
    "endedAtMs",
    "isolation",
    "operations",
    "outcome",
    "result",
    "startedAtMs",
  ]);
  const isolation = record(verifier.isolation, "agent parity evidence.archive.verifier.isolation");
  exactKeys(isolation, "agent parity evidence.archive.verifier.isolation", [
    "attemptNonce",
    "containerId",
    "containerNonce",
    "imageId",
    "implementationId",
    "labels",
    "workspaceBindHash",
  ]);
  const labels = record(isolation.labels, "agent parity evidence.archive.verifier.isolation.labels");
  exactKeys(labels, "agent parity evidence.archive.verifier.isolation.labels", [
    EXECUTED_VERIFIER_LABEL,
    EXECUTED_VERIFIER_ATTEMPT_LABEL,
    EXECUTED_VERIFIER_CONTAINER_LABEL,
  ]);
  const cleanup = record(verifier.cleanup, "agent parity evidence.archive.verifier.cleanup");
  exactKeys(cleanup, "agent parity evidence.archive.verifier.cleanup", [
    "completedAtMs",
    "identity",
    "outcome",
  ]);
  const result = record(verifier.result, "agent parity evidence.archive.verifier.result");
  exactKeys(result, "agent parity evidence.archive.verifier.result", [
    "requirementEvidence",
    "requirementEvidenceHash",
    "status",
  ]);
  const operations = record(verifier.operations, "agent parity evidence.archive.verifier.operations");
  exactKeys(operations, "agent parity evidence.archive.verifier.operations", [
    "commandCount",
    "count",
    "failedCount",
  ]);
  if (!Array.isArray(result.requirementEvidence)) {
    failure("agent parity evidence.archive.verifier.result.requirementEvidence must be an array");
  }
  const requirementEvidence = result.requirementEvidence.map((entry, index) => {
    const item = record(entry, `agent parity evidence.archive.verifier.result.requirementEvidence[${index}]`);
    exactKeys(item, `agent parity evidence.archive.verifier.result.requirementEvidence[${index}]`, [
      "requirement",
      "status",
    ], ["checkId", "checkKind"]);
    if (item.status !== "verified") {
      failure(`agent parity evidence.archive.verifier.result.requirementEvidence[${index}].status must be verified`);
    }
    return {
      requirement: string(item.requirement, `agent parity evidence.archive.verifier.result.requirementEvidence[${index}].requirement`),
      status: "verified",
      ...(item.checkId === undefined
        ? {}
        : { checkId: string(item.checkId, `agent parity evidence.archive.verifier.result.requirementEvidence[${index}].checkId`) }),
      ...(item.checkKind === undefined
        ? {}
        : { checkKind: string(item.checkKind, `agent parity evidence.archive.verifier.result.requirementEvidence[${index}].checkKind`) }),
    };
  });
  const normalized = {
    receiptProtocol: string(parity.receiptProtocol, "agent parity evidence.receiptProtocol"),
    receiptFingerprint: string(parity.receiptFingerprint, "agent parity evidence.receiptFingerprint"),
    profileId: string(parity.profileId, "agent parity evidence.profileId"),
    compositionFingerprint: string(parity.compositionFingerprint, "agent parity evidence.compositionFingerprint"),
    archiveSha256: string(parity.archiveSha256, "agent parity evidence.archiveSha256"),
    successfulAgentTaskRuns: integer(
      parity.successfulAgentTaskRuns,
      "agent parity evidence.successfulAgentTaskRuns",
      1,
    ),
    archive: {
      protocol: string(archive.protocol, "agent parity evidence.archive.protocol"),
      receiptFingerprint: string(archive.receiptFingerprint, "agent parity evidence.archive.receiptFingerprint"),
      release: {
        protocol: string(release.protocol, "agent parity evidence.archive.release.protocol"),
        target: string(release.target, "agent parity evidence.archive.release.target"),
        attemptId: string(release.attemptId, "agent parity evidence.archive.release.attemptId"),
        taskId: string(release.taskId, "agent parity evidence.archive.release.taskId"),
        taskBindingSha256: string(
          release.taskBindingSha256,
          "agent parity evidence.archive.release.taskBindingSha256",
        ),
      },
      composition: {
        protocol: string(composition.protocol, "agent parity evidence.archive.composition.protocol"),
        profileId: string(composition.profileId, "agent parity evidence.archive.composition.profileId"),
        compositionFingerprint: string(
          composition.compositionFingerprint,
          "agent parity evidence.archive.composition.compositionFingerprint",
        ),
        executedVerification: {
          isolationUnavailable: string(
            executedVerification.isolationUnavailable,
            "agent parity evidence.archive.composition.executedVerification.isolationUnavailable",
          ),
          verifierImplementationId: string(
            executedVerification.verifierImplementationId,
            "agent parity evidence.archive.composition.executedVerification.verifierImplementationId",
          ),
        },
      },
      run: {
        runId: string(run.runId, "agent parity evidence.archive.run.runId"),
        taskId: string(run.taskId, "agent parity evidence.archive.run.taskId"),
        taskAttemptId: string(run.taskAttemptId, "agent parity evidence.archive.run.taskAttemptId"),
        startedAtMs: integer(run.startedAtMs, "agent parity evidence.archive.run.startedAtMs"),
        endedAtMs: integer(run.endedAtMs, "agent parity evidence.archive.run.endedAtMs"),
        outcome: string(run.outcome, "agent parity evidence.archive.run.outcome"),
      },
      verifier: {
        attemptId: string(verifier.attemptId, "agent parity evidence.archive.verifier.attemptId"),
        isolation: {
          implementationId: string(isolation.implementationId, "agent parity evidence.archive.verifier.isolation.implementationId"),
          imageId: string(isolation.imageId, "agent parity evidence.archive.verifier.isolation.imageId"),
          containerId: string(isolation.containerId, "agent parity evidence.archive.verifier.isolation.containerId"),
          attemptNonce: string(isolation.attemptNonce, "agent parity evidence.archive.verifier.isolation.attemptNonce"),
          containerNonce: string(isolation.containerNonce, "agent parity evidence.archive.verifier.isolation.containerNonce"),
          labels: {
            [EXECUTED_VERIFIER_LABEL]: string(
              labels[EXECUTED_VERIFIER_LABEL],
              `agent parity evidence.archive.verifier.isolation.labels.${EXECUTED_VERIFIER_LABEL}`,
            ),
            [EXECUTED_VERIFIER_ATTEMPT_LABEL]: string(
              labels[EXECUTED_VERIFIER_ATTEMPT_LABEL],
              `agent parity evidence.archive.verifier.isolation.labels.${EXECUTED_VERIFIER_ATTEMPT_LABEL}`,
            ),
            [EXECUTED_VERIFIER_CONTAINER_LABEL]: string(
              labels[EXECUTED_VERIFIER_CONTAINER_LABEL],
              `agent parity evidence.archive.verifier.isolation.labels.${EXECUTED_VERIFIER_CONTAINER_LABEL}`,
            ),
          },
          workspaceBindHash: string(isolation.workspaceBindHash, "agent parity evidence.archive.verifier.isolation.workspaceBindHash"),
        },
        startedAtMs: integer(verifier.startedAtMs, "agent parity evidence.archive.verifier.startedAtMs"),
        endedAtMs: integer(verifier.endedAtMs, "agent parity evidence.archive.verifier.endedAtMs"),
        outcome: string(verifier.outcome, "agent parity evidence.archive.verifier.outcome"),
        result: {
          status: string(result.status, "agent parity evidence.archive.verifier.result.status"),
          requirementEvidence,
          requirementEvidenceHash: string(
            result.requirementEvidenceHash,
            "agent parity evidence.archive.verifier.result.requirementEvidenceHash",
          ),
        },
        operations: {
          count: integer(operations.count, "agent parity evidence.archive.verifier.operations.count", 1),
          commandCount: integer(operations.commandCount, "agent parity evidence.archive.verifier.operations.commandCount"),
          failedCount: integer(operations.failedCount, "agent parity evidence.archive.verifier.operations.failedCount"),
        },
        cleanup: {
          identity: string(cleanup.identity, "agent parity evidence.archive.verifier.cleanup.identity"),
          completedAtMs: integer(cleanup.completedAtMs, "agent parity evidence.archive.verifier.cleanup.completedAtMs"),
          outcome: string(cleanup.outcome, "agent parity evidence.archive.verifier.cleanup.outcome"),
        },
      },
    },
  };
  if (
    normalized.receiptProtocol !== "omega-alpha-parity-receipt/v4" ||
    normalized.profileId !== "alpha-parity-v1" ||
    !SHA256_HEX.test(normalized.receiptFingerprint) ||
    !SHA256_HEX.test(normalized.compositionFingerprint) ||
    !SHA256_HEX.test(normalized.archiveSha256) ||
    normalized.successfulAgentTaskRuns !== 1 ||
    normalized.archive.protocol !== normalized.receiptProtocol ||
    normalized.archive.receiptFingerprint !== normalized.receiptFingerprint ||
    normalized.archive.release.protocol !== "omega-alpha-parity-release-attempt/v1" ||
    normalized.archive.release.target !== "terminal-bench-v2" ||
    !RESOURCE_ID.test(normalized.archive.release.attemptId) ||
    !RESOURCE_ID.test(normalized.archive.release.taskId) ||
    !SHA256_HEX.test(normalized.archive.release.taskBindingSha256) ||
    normalized.archive.composition.protocol !== "omega-alpha-runtime-composition-reference/v1" ||
    normalized.archive.composition.profileId !== normalized.profileId ||
    normalized.archive.composition.compositionFingerprint !== normalized.compositionFingerprint ||
    normalized.archive.composition.executedVerification.isolationUnavailable !== "block" ||
    normalized.archive.composition.executedVerification.verifierImplementationId !==
      normalized.archive.verifier.isolation.implementationId ||
    !/^sha256:[a-f0-9]{64}$/u.test(normalized.archive.verifier.isolation.imageId) ||
    !CONTAINER_ID.test(normalized.archive.verifier.isolation.containerId) ||
    !RESOURCE_ID.test(normalized.archive.verifier.attemptId) ||
    normalized.archive.verifier.attemptId !== normalized.archive.verifier.isolation.attemptNonce ||
    !RESOURCE_ID.test(normalized.archive.verifier.isolation.attemptNonce) ||
    !RESOURCE_ID.test(normalized.archive.verifier.isolation.containerNonce) ||
    normalized.archive.verifier.isolation.labels[EXECUTED_VERIFIER_LABEL] !== "true" ||
    normalized.archive.verifier.isolation.labels[EXECUTED_VERIFIER_ATTEMPT_LABEL] !==
      normalized.archive.verifier.isolation.attemptNonce ||
    normalized.archive.verifier.isolation.labels[EXECUTED_VERIFIER_CONTAINER_LABEL] !==
      normalized.archive.verifier.isolation.containerNonce ||
    !SHA256_HEX.test(normalized.archive.verifier.isolation.workspaceBindHash) ||
    normalized.archive.run.outcome !== "completed" ||
    normalized.archive.run.taskId !== normalized.archive.release.taskId ||
    normalized.archive.run.endedAtMs < normalized.archive.run.startedAtMs ||
    normalized.archive.verifier.outcome !== "verified" ||
    normalized.archive.verifier.startedAtMs < normalized.archive.run.startedAtMs ||
    normalized.archive.verifier.endedAtMs < normalized.archive.verifier.startedAtMs ||
    normalized.archive.verifier.endedAtMs > normalized.archive.run.endedAtMs ||
    normalized.archive.verifier.result.status !== "verified" ||
    normalized.archive.verifier.result.requirementEvidence.length === 0 ||
    !SHA256_HEX.test(normalized.archive.verifier.result.requirementEvidenceHash) ||
    normalized.archive.verifier.result.requirementEvidenceHash !==
      sha256TuiReleaseRuntimeJson(normalized.archive.verifier.result.requirementEvidence) ||
    normalized.archive.verifier.operations.commandCount > normalized.archive.verifier.operations.count ||
    normalized.archive.verifier.operations.failedCount > normalized.archive.verifier.operations.count ||
    normalized.archive.verifier.cleanup.identity !== normalized.archive.verifier.isolation.containerId ||
    normalized.archive.verifier.cleanup.completedAtMs < normalized.archive.verifier.startedAtMs ||
    normalized.archive.verifier.cleanup.completedAtMs > normalized.archive.verifier.endedAtMs ||
    normalized.archive.verifier.cleanup.outcome !== "completed" ||
    normalized.receiptFingerprint !== sha256TuiReleaseRuntimeJson({
      protocol: normalized.archive.protocol,
      release: normalized.archive.release,
      composition: normalized.archive.composition,
      run: normalized.archive.run,
      verifier: normalized.archive.verifier,
    }) ||
    normalized.archiveSha256 !== sha256TuiReleaseRuntimeJson(normalized.archive)
  ) {
    failure("agent parity receipt is not an exact runtime-issued alpha receipt archive");
  }
  return normalized;
}

/**
 * Normalize the archival form of a runtime-issued execution attestation. This path deliberately
 * proves completed isolated execution only; the official benchmark grader remains the quality
 * authority when the verifier has no public requirement witness.
 */
function normalizedExecutionAttestation(value) {
  const attestation = record(value, "agent execution attestation");
  exactKeys(attestation, "agent execution attestation", [
    "composition",
    "executionFingerprint",
    "protocol",
    "release",
    "run",
    "verifier",
  ]);
  const release = record(attestation.release, "agent execution attestation.release");
  exactKeys(release, "agent execution attestation.release", [
    "attemptId",
    "protocol",
    "taskBindingSha256",
    "taskId",
    "target",
  ]);
  const composition = record(attestation.composition, "agent execution attestation.composition");
  exactKeys(composition, "agent execution attestation.composition", [
    "compositionFingerprint",
    "executedVerification",
    "profileId",
    "protocol",
  ]);
  const executedVerification = record(
    composition.executedVerification,
    "agent execution attestation.composition.executedVerification",
  );
  exactKeys(executedVerification, "agent execution attestation.composition.executedVerification", [
    "isolationUnavailable",
    "verifierImplementationId",
  ]);
  const run = record(attestation.run, "agent execution attestation.run");
  exactKeys(run, "agent execution attestation.run", [
    "endedAtMs",
    "outcome",
    "runId",
    "startedAtMs",
    "taskAttemptId",
    "taskId",
  ]);
  const verifier = record(attestation.verifier, "agent execution attestation.verifier");
  exactKeys(verifier, "agent execution attestation.verifier", [
    "attemptId",
    "cleanup",
    "endedAtMs",
    "isolation",
    "operations",
    "outcome",
    "result",
    "startedAtMs",
  ]);
  const isolation = record(verifier.isolation, "agent execution attestation.verifier.isolation");
  exactKeys(isolation, "agent execution attestation.verifier.isolation", [
    "attemptNonce",
    "containerId",
    "containerNonce",
    "imageId",
    "implementationId",
    "labels",
    "workspaceBindHash",
  ]);
  const labels = record(isolation.labels, "agent execution attestation.verifier.isolation.labels");
  exactKeys(labels, "agent execution attestation.verifier.isolation.labels", [
    EXECUTED_VERIFIER_LABEL,
    EXECUTED_VERIFIER_ATTEMPT_LABEL,
    EXECUTED_VERIFIER_CONTAINER_LABEL,
  ]);
  const cleanup = record(verifier.cleanup, "agent execution attestation.verifier.cleanup");
  exactKeys(cleanup, "agent execution attestation.verifier.cleanup", [
    "completedAtMs",
    "identity",
    "outcome",
  ]);
  const result = record(verifier.result, "agent execution attestation.verifier.result");
  exactKeys(result, "agent execution attestation.verifier.result", [
    "requirementEvidence",
    "requirementEvidenceHash",
    "status",
    "withheldReason",
  ]);
  const operations = record(verifier.operations, "agent execution attestation.verifier.operations");
  exactKeys(operations, "agent execution attestation.verifier.operations", [
    "commandCount",
    "count",
    "failedCount",
  ]);
  if (!Array.isArray(result.requirementEvidence)) {
    failure("agent execution attestation.verifier.result.requirementEvidence must be an array");
  }
  const requirementEvidence = result.requirementEvidence.map((entry, index) => {
    const item = record(entry, `agent execution attestation.verifier.result.requirementEvidence[${index}]`);
    exactKeys(item, `agent execution attestation.verifier.result.requirementEvidence[${index}]`, [
      "requirement",
      "status",
    ], ["checkId", "checkKind"]);
    const status = string(
      item.status,
      `agent execution attestation.verifier.result.requirementEvidence[${index}].status`,
    );
    if (status !== "verified" && status !== "failed" && status !== "unverified") {
      failure(`agent execution attestation.verifier.result.requirementEvidence[${index}].status is unsupported`);
    }
    return {
      requirement: string(
        item.requirement,
        `agent execution attestation.verifier.result.requirementEvidence[${index}].requirement`,
      ),
      status,
      ...(item.checkId === undefined
        ? {}
        : { checkId: string(item.checkId, `agent execution attestation.verifier.result.requirementEvidence[${index}].checkId`) }),
      ...(item.checkKind === undefined
        ? {}
        : { checkKind: string(item.checkKind, `agent execution attestation.verifier.result.requirementEvidence[${index}].checkKind`) }),
    };
  });
  const normalized = {
    protocol: string(attestation.protocol, "agent execution attestation.protocol"),
    executionFingerprint: string(
      attestation.executionFingerprint,
      "agent execution attestation.executionFingerprint",
    ),
    release: {
      protocol: string(release.protocol, "agent execution attestation.release.protocol"),
      target: string(release.target, "agent execution attestation.release.target"),
      attemptId: string(release.attemptId, "agent execution attestation.release.attemptId"),
      taskId: string(release.taskId, "agent execution attestation.release.taskId"),
      taskBindingSha256: string(
        release.taskBindingSha256,
        "agent execution attestation.release.taskBindingSha256",
      ),
    },
    composition: {
      protocol: string(composition.protocol, "agent execution attestation.composition.protocol"),
      profileId: string(composition.profileId, "agent execution attestation.composition.profileId"),
      compositionFingerprint: string(
        composition.compositionFingerprint,
        "agent execution attestation.composition.compositionFingerprint",
      ),
      executedVerification: {
        isolationUnavailable: string(
          executedVerification.isolationUnavailable,
          "agent execution attestation.composition.executedVerification.isolationUnavailable",
        ),
        verifierImplementationId: string(
          executedVerification.verifierImplementationId,
          "agent execution attestation.composition.executedVerification.verifierImplementationId",
        ),
      },
    },
    run: {
      runId: string(run.runId, "agent execution attestation.run.runId"),
      taskId: string(run.taskId, "agent execution attestation.run.taskId"),
      taskAttemptId: string(run.taskAttemptId, "agent execution attestation.run.taskAttemptId"),
      startedAtMs: integer(run.startedAtMs, "agent execution attestation.run.startedAtMs"),
      endedAtMs: integer(run.endedAtMs, "agent execution attestation.run.endedAtMs"),
      outcome: string(run.outcome, "agent execution attestation.run.outcome"),
    },
    verifier: {
      attemptId: string(verifier.attemptId, "agent execution attestation.verifier.attemptId"),
      isolation: {
        implementationId: string(
          isolation.implementationId,
          "agent execution attestation.verifier.isolation.implementationId",
        ),
        imageId: string(isolation.imageId, "agent execution attestation.verifier.isolation.imageId"),
        containerId: string(
          isolation.containerId,
          "agent execution attestation.verifier.isolation.containerId",
        ),
        attemptNonce: string(
          isolation.attemptNonce,
          "agent execution attestation.verifier.isolation.attemptNonce",
        ),
        containerNonce: string(
          isolation.containerNonce,
          "agent execution attestation.verifier.isolation.containerNonce",
        ),
        labels: {
          [EXECUTED_VERIFIER_LABEL]: string(
            labels[EXECUTED_VERIFIER_LABEL],
            `agent execution attestation.verifier.isolation.labels.${EXECUTED_VERIFIER_LABEL}`,
          ),
          [EXECUTED_VERIFIER_ATTEMPT_LABEL]: string(
            labels[EXECUTED_VERIFIER_ATTEMPT_LABEL],
            `agent execution attestation.verifier.isolation.labels.${EXECUTED_VERIFIER_ATTEMPT_LABEL}`,
          ),
          [EXECUTED_VERIFIER_CONTAINER_LABEL]: string(
            labels[EXECUTED_VERIFIER_CONTAINER_LABEL],
            `agent execution attestation.verifier.isolation.labels.${EXECUTED_VERIFIER_CONTAINER_LABEL}`,
          ),
        },
        workspaceBindHash: string(
          isolation.workspaceBindHash,
          "agent execution attestation.verifier.isolation.workspaceBindHash",
        ),
      },
      startedAtMs: integer(verifier.startedAtMs, "agent execution attestation.verifier.startedAtMs"),
      endedAtMs: integer(verifier.endedAtMs, "agent execution attestation.verifier.endedAtMs"),
      outcome: string(verifier.outcome, "agent execution attestation.verifier.outcome"),
      result: {
        status: string(result.status, "agent execution attestation.verifier.result.status"),
        withheldReason: string(
          result.withheldReason,
          "agent execution attestation.verifier.result.withheldReason",
        ),
        requirementEvidence,
        requirementEvidenceHash: string(
          result.requirementEvidenceHash,
          "agent execution attestation.verifier.result.requirementEvidenceHash",
        ),
      },
      operations: {
        count: integer(operations.count, "agent execution attestation.verifier.operations.count", 1),
        commandCount: integer(
          operations.commandCount,
          "agent execution attestation.verifier.operations.commandCount",
        ),
        failedCount: integer(
          operations.failedCount,
          "agent execution attestation.verifier.operations.failedCount",
        ),
      },
      cleanup: {
        identity: string(cleanup.identity, "agent execution attestation.verifier.cleanup.identity"),
        completedAtMs: integer(
          cleanup.completedAtMs,
          "agent execution attestation.verifier.cleanup.completedAtMs",
        ),
        outcome: string(cleanup.outcome, "agent execution attestation.verifier.cleanup.outcome"),
      },
    },
  };
  const evidenceHasVerifiedRequirement = normalized.verifier.result.requirementEvidence.some(
    (entry) => entry.status === "verified",
  );
  const evidenceIsStrictlyVerified =
    normalized.verifier.result.requirementEvidence.length > 0 &&
    normalized.verifier.result.requirementEvidence.every((entry) => entry.status === "verified");
  const expectedWithheldReason = normalized.verifier.result.requirementEvidence.length === 0
    ? "no_public_requirement_evidence"
    : evidenceHasVerifiedRequirement
      ? "incomplete_public_requirement_evidence"
      : "no_verified_public_requirement_evidence";
  if (
    normalized.protocol !== "omega-alpha-parity-execution-attestation/v2" ||
    !SHA256_HEX.test(normalized.executionFingerprint) ||
    normalized.release.protocol !== "omega-alpha-parity-release-attempt/v1" ||
    normalized.release.target !== "terminal-bench-v2" ||
    !RESOURCE_ID.test(normalized.release.attemptId) ||
    !RESOURCE_ID.test(normalized.release.taskId) ||
    !SHA256_HEX.test(normalized.release.taskBindingSha256) ||
    normalized.composition.protocol !== "omega-alpha-runtime-composition-reference/v1" ||
    normalized.composition.profileId !== "alpha-parity-v1" ||
    !SHA256_HEX.test(normalized.composition.compositionFingerprint) ||
    normalized.composition.executedVerification.isolationUnavailable !== "block" ||
    normalized.composition.executedVerification.verifierImplementationId !==
      normalized.verifier.isolation.implementationId ||
    !/^sha256:[a-f0-9]{64}$/u.test(normalized.verifier.isolation.imageId) ||
    !CONTAINER_ID.test(normalized.verifier.isolation.containerId) ||
    !RESOURCE_ID.test(normalized.verifier.attemptId) ||
    normalized.verifier.attemptId !== normalized.verifier.isolation.attemptNonce ||
    !RESOURCE_ID.test(normalized.verifier.isolation.attemptNonce) ||
    !RESOURCE_ID.test(normalized.verifier.isolation.containerNonce) ||
    normalized.verifier.isolation.labels[EXECUTED_VERIFIER_LABEL] !== "true" ||
    normalized.verifier.isolation.labels[EXECUTED_VERIFIER_ATTEMPT_LABEL] !==
      normalized.verifier.isolation.attemptNonce ||
    normalized.verifier.isolation.labels[EXECUTED_VERIFIER_CONTAINER_LABEL] !==
      normalized.verifier.isolation.containerNonce ||
    !SHA256_HEX.test(normalized.verifier.isolation.workspaceBindHash) ||
    normalized.run.outcome !== "completed" ||
    normalized.run.taskId !== normalized.release.taskId ||
    normalized.run.endedAtMs < normalized.run.startedAtMs ||
    normalized.verifier.outcome !== "completed" ||
    normalized.verifier.startedAtMs < normalized.run.startedAtMs ||
    normalized.verifier.endedAtMs < normalized.verifier.startedAtMs ||
    normalized.verifier.endedAtMs > normalized.run.endedAtMs ||
    normalized.verifier.result.status !== "unverified" ||
    evidenceIsStrictlyVerified ||
    normalized.verifier.result.withheldReason !== expectedWithheldReason ||
    !SHA256_HEX.test(normalized.verifier.result.requirementEvidenceHash) ||
    normalized.verifier.result.requirementEvidenceHash !==
      sha256TuiReleaseRuntimeJson(normalized.verifier.result.requirementEvidence) ||
    normalized.verifier.operations.commandCount > normalized.verifier.operations.count ||
    normalized.verifier.operations.failedCount > normalized.verifier.operations.count ||
    normalized.verifier.cleanup.identity !== normalized.verifier.isolation.containerId ||
    normalized.verifier.cleanup.completedAtMs < normalized.verifier.startedAtMs ||
    normalized.verifier.cleanup.completedAtMs > normalized.verifier.endedAtMs ||
    normalized.verifier.cleanup.outcome !== "completed" ||
    normalized.executionFingerprint !== sha256TuiReleaseRuntimeJson({
      protocol: normalized.protocol,
      release: normalized.release,
      composition: normalized.composition,
      run: normalized.run,
      verifier: normalized.verifier,
    })
  ) {
    failure("agent execution attestation is not an exact runtime-issued alpha execution archive");
  }
  return normalized;
}

function normalizedRuntimeAgentEvidence(value, label) {
  const input = record(value, label);
  const hasAgentParity = Object.prototype.hasOwnProperty.call(input, "agentParity");
  const hasExecutionAttestation = Object.prototype.hasOwnProperty.call(input, "agentExecutionAttestation");
  if (hasAgentParity === hasExecutionAttestation) {
    failure(`${label} must contain exactly one of agentParity or agentExecutionAttestation`);
  }
  return hasAgentParity
    ? { kind: "verified-parity", value: normalizedParity(input.agentParity) }
    : { kind: "executed-unverified", value: normalizedExecutionAttestation(input.agentExecutionAttestation) };
}

function evidenceOrigin(observation, requested) {
  if (requested !== undefined) return requested;
  const providerAttempts = observation.providerOperations?.attempts ?? [];
  const terminalTools = observation.terminalToolOperations?.operations ?? [];
  return [...providerAttempts, ...terminalTools].some((entry) => entry?.testOnly === true)
    ? "test-fixture"
    : "live-runtime-produced";
}

function normalizedReceiptBinding(value, label = "runtime receipt binding") {
  const binding = record(value, label);
  exactKeys(binding, label, [
    "protocol",
    "receiptFingerprint",
    "releaseAttemptId",
    "releaseProtocol",
    "releaseTaskBindingSha256",
    "releaseTarget",
    "runId",
    "taskAttemptId",
    "taskId",
  ]);
  const normalized = {
    protocol: string(binding.protocol, `${label}.protocol`),
    releaseProtocol: string(binding.releaseProtocol, `${label}.releaseProtocol`),
    releaseTarget: string(binding.releaseTarget, `${label}.releaseTarget`),
    releaseAttemptId: string(binding.releaseAttemptId, `${label}.releaseAttemptId`),
    releaseTaskBindingSha256: string(
      binding.releaseTaskBindingSha256,
      `${label}.releaseTaskBindingSha256`,
    ),
    runId: string(binding.runId, `${label}.runId`),
    taskId: string(binding.taskId, `${label}.taskId`),
    taskAttemptId: string(binding.taskAttemptId, `${label}.taskAttemptId`),
    receiptFingerprint: string(binding.receiptFingerprint, `${label}.receiptFingerprint`),
  };
  if (
    normalized.protocol !== TUI_RELEASE_RECEIPT_BINDING_PROTOCOL ||
    normalized.releaseProtocol !== "omega-alpha-parity-release-attempt/v1" ||
    normalized.releaseTarget !== "terminal-bench-v2" ||
    !RESOURCE_ID.test(normalized.taskId) ||
    !SHA256_HEX.test(normalized.releaseTaskBindingSha256) ||
    !RESOURCE_ID.test(normalized.releaseAttemptId) ||
    !RESOURCE_ID.test(normalized.runId) ||
    !RESOURCE_ID.test(normalized.taskAttemptId) ||
    !SHA256_HEX.test(normalized.receiptFingerprint)
  ) {
    failure(`${label} is not a Terminal-Bench alpha release binding`);
  }
  return normalized;
}

function normalizedExecutionAttestationBinding(value, label = "runtime execution attestation binding") {
  const binding = record(value, label);
  exactKeys(binding, label, [
    "executionFingerprint",
    "protocol",
    "releaseAttemptId",
    "releaseProtocol",
    "releaseTaskBindingSha256",
    "releaseTarget",
    "runId",
    "taskAttemptId",
    "taskId",
  ]);
  const normalized = {
    protocol: string(binding.protocol, `${label}.protocol`),
    releaseProtocol: string(binding.releaseProtocol, `${label}.releaseProtocol`),
    releaseTarget: string(binding.releaseTarget, `${label}.releaseTarget`),
    releaseAttemptId: string(binding.releaseAttemptId, `${label}.releaseAttemptId`),
    releaseTaskBindingSha256: string(
      binding.releaseTaskBindingSha256,
      `${label}.releaseTaskBindingSha256`,
    ),
    runId: string(binding.runId, `${label}.runId`),
    taskId: string(binding.taskId, `${label}.taskId`),
    taskAttemptId: string(binding.taskAttemptId, `${label}.taskAttemptId`),
    executionFingerprint: string(binding.executionFingerprint, `${label}.executionFingerprint`),
  };
  if (
    normalized.protocol !== TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL ||
    normalized.releaseProtocol !== "omega-alpha-parity-release-attempt/v1" ||
    normalized.releaseTarget !== "terminal-bench-v2" ||
    !RESOURCE_ID.test(normalized.taskId) ||
    !SHA256_HEX.test(normalized.releaseTaskBindingSha256) ||
    !RESOURCE_ID.test(normalized.releaseAttemptId) ||
    !RESOURCE_ID.test(normalized.runId) ||
    !RESOURCE_ID.test(normalized.taskAttemptId) ||
    !SHA256_HEX.test(normalized.executionFingerprint)
  ) {
    failure(`${label} is not a Terminal-Bench alpha execution attestation binding`);
  }
  return normalized;
}

/**
 * Build the post-run evidence from the controller-owned observation ledger. No caller-supplied
 * aggregate is accepted: all aggregate counts and maxima are derived from direct receipts here.
 */
export function createTuiReleaseRuntimeEvidence(input) {
  const runtime = runtimeConfiguration(input.runtime, "runtime evidence.runtime");
  const observation = record(input.observation, "runtime evidence.observation");
  const agentEvidence = normalizedRuntimeAgentEvidence(input, "runtime evidence input");
  const rawProviderAttempts = Array.isArray(observation.providerOperations?.attempts)
    ? observation.providerOperations.attempts
    : failure("runtime evidence observation has no provider attempts");
  const rawTerminalTools = Array.isArray(observation.terminalToolOperations?.operations)
    ? observation.terminalToolOperations.operations
    : failure("runtime evidence observation has no terminal tool operations");
  const providerAttempts = rawProviderAttempts.map(providerEvidenceEntry)
    .sort((left, right) => left.attemptIndex - right.attemptIndex);
  const terminalToolOperations = rawTerminalTools.map(terminalToolEvidenceEntry)
    .sort((left, right) => left.operationIndex - right.operationIndex);
  const operationCount = new Set(providerAttempts.map((entry) => entry.operationIndex)).size;
  const successfulAttemptCount = providerAttempts.filter((entry) => entry.outcome.status === "success").length;
  const promotionalSuccessfulAttemptCount = providerAttempts.filter((entry) =>
    entry.outcome.status === "success" && entry.outcome.modelVisibleOutput &&
    entry.testOnly === false && entry.physicalProviderId === runtime.provider.providerId &&
    canonicalTuiReleaseRuntimeJson(entry.configured) === canonicalTuiReleaseRuntimeJson(runtime.provider)
  ).length;
  const maxProviderDuration = Math.max(0, ...providerAttempts.map((entry) => entry.durationMs));
  const maxTerminalDuration = Math.max(0, ...terminalToolOperations.map((entry) => entry.durationMs));
  const origin = evidenceOrigin(observation, input.origin);
  const observationBinding = agentEvidence.kind === "verified-parity"
    ? normalizedReceiptBinding(
      observation.receiptBinding,
      "runtime evidence observation.receiptBinding",
    )
    : normalizedExecutionAttestationBinding(
      observation.executionAttestationBinding,
      "runtime evidence observation.executionAttestationBinding",
    );
  return {
    protocol: TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL,
    kind: TUI_RELEASE_RUNTIME_EVIDENCE_KIND,
    phase: TUI_RELEASE_RUNTIME_EVIDENCE_PHASE,
    source: "runtime-observed-completed-operations",
    origin,
    runtime: {
      ...runtime,
      providerOperations: {
        kind: TUI_RELEASE_RUNTIME_PROVIDER_OPERATIONS_KIND,
        source: "direct-runtime-provider-boundary-receipts",
        operationCount,
        attemptCount: providerAttempts.length,
        successfulAttemptCount,
        promotionalSuccessfulAttemptCount,
        attempts: providerAttempts,
      },
      terminalToolOperations: {
        kind: TUI_RELEASE_RUNTIME_TOOL_OPERATIONS_KIND,
        source: "direct-runtime-terminal-tool-boundary-receipts",
        operationCount: terminalToolOperations.length,
        operations: terminalToolOperations,
      },
      observations: {
        kind: TUI_RELEASE_RUNTIME_OBSERVATIONS_KIND,
        source: "runtime-observed-completed-operations",
        origin,
        ...(agentEvidence.kind === "verified-parity"
          ? { receiptBinding: observationBinding }
          : { executionAttestationBinding: observationBinding }),
        benchmarkTrials: observation.benchmarkTrials,
        completedModelTurns: observation.completedModelTurns,
        maxCompletedModelTurnIndex: observation.maxCompletedModelTurnIndex,
        completedToolOperations: observation.completedToolOperations,
        maxCompletedToolDurationMs: observation.maxCompletedToolDurationMs,
        completedTerminalToolOperations: observation.completedTerminalToolOperations,
        maxCompletedTerminalToolDurationMs: maxTerminalDuration,
        providerOperationCount: operationCount,
        providerAttemptCount: providerAttempts.length,
        maxCompletedProviderOperationDurationMs: maxProviderDuration,
      },
    },
    ...(agentEvidence.kind === "verified-parity"
      ? { agentParity: agentEvidence.value }
      : { agentExecutionAttestation: agentEvidence.value }),
  };
}

function validateProviderOperations(value, runtime, options) {
  const operations = record(value, "runtime.providerOperations");
  exactKeys(operations, "runtime.providerOperations", [
    "attemptCount",
    "attempts",
    "kind",
    "operationCount",
    "promotionalSuccessfulAttemptCount",
    "source",
    "successfulAttemptCount",
  ]);
  if (
    operations.kind !== TUI_RELEASE_RUNTIME_PROVIDER_OPERATIONS_KIND ||
    operations.source !== "direct-runtime-provider-boundary-receipts" ||
    !Array.isArray(operations.attempts)
  ) {
    failure("runtime.providerOperations does not use the direct receipt ledger");
  }
  const attempts = operations.attempts.map((entry, index) => {
    const evidence = record(entry, `runtime.providerOperations.attempts[${index}]`);
    exactKeys(evidence, `runtime.providerOperations.attempts[${index}]`, [
      "attemptIndex",
      "attemptInOperation",
      "benchmarkTrialIndex",
      "configured",
      "directRuntimeReceiptSha256",
      "durationMs",
      "endedMonotonicMs",
      "operation",
      "operationIndex",
      "outcome",
      "physicalProviderId",
      "protocol",
      "role",
      "runtimeRunIndex",
      "startedMonotonicMs",
      "testOnly",
    ], ["modelTurnIndex"]);
    const { directRuntimeReceiptSha256: digestValue, ...directReceipt } = evidence;
    const direct = normalizedProviderAttempt(directReceipt, `runtime.providerOperations.attempts[${index}]`);
    const digest = string(digestValue, `runtime.providerOperations.attempts[${index}].directRuntimeReceiptSha256`);
    if (!SHA256_HEX.test(digest) || digest !== directProviderOperationReceiptSha256(direct)) {
      failure("a direct provider receipt digest does not bind its physical attempt");
    }
    if (direct.attemptIndex !== index + 1 || direct.benchmarkTrialIndex !== 1) {
      failure("physical provider attempts are not globally contiguous in the one benchmark trial");
    }
    if (canonicalTuiReleaseRuntimeJson(direct.configured) !== canonicalTuiReleaseRuntimeJson(runtime.provider)) {
      failure("a physical provider attempt does not match the constructed runtime route");
    }
    if (direct.physicalProviderId !== runtime.provider.providerId) {
      failure("a physical provider attempt does not match the configured physical provider ID");
    }
    if (options.origin === "live-runtime-produced" && direct.testOnly !== false) {
      failure("a live promotion candidate includes a test-only provider attempt");
    }
    return { ...direct, directRuntimeReceiptSha256: digest };
  });
  const operationIndexes = [...new Set(attempts.map((entry) => entry.operationIndex))].sort((left, right) => left - right);
  if (
    operations.attemptCount !== attempts.length ||
    operations.operationCount !== operationIndexes.length ||
    operationIndexes.some((entry, index) => entry !== index + 1)
  ) {
    failure("runtime.providerOperations counts or logical operation indexes are inconsistent");
  }
  for (const operationIndex of operationIndexes) {
    const members = attempts.filter((entry) => entry.operationIndex === operationIndex)
      .sort((left, right) => left.attemptInOperation - right.attemptInOperation);
    if (members.some((entry, index) => entry.attemptInOperation !== index + 1)) {
      failure("retry attempts are not contiguous within their physical provider operation");
    }
    // A transport retry is allowed only before any model-visible result escaped. Treating a
    // completed/visible attempt as retryable would let a receipt conceal a model replay.
    if (members.slice(0, -1).some((entry) =>
      entry.outcome.status === "success" || entry.outcome.modelVisibleOutput
    )) {
      failure("a physical provider retry follows model-visible output or a completed attempt");
    }
  }
  const successfulAttemptCount = attempts.filter((entry) => entry.outcome.status === "success").length;
  const promotionalSuccessfulAttemptCount = attempts.filter((entry) =>
    entry.outcome.status === "success" && entry.outcome.modelVisibleOutput && entry.testOnly === false
  ).length;
  if (
    operations.successfulAttemptCount !== successfulAttemptCount ||
    operations.promotionalSuccessfulAttemptCount !== promotionalSuccessfulAttemptCount
  ) {
    failure("runtime.providerOperations success counts are inconsistent");
  }
  return {
    kind: TUI_RELEASE_RUNTIME_PROVIDER_OPERATIONS_KIND,
    source: "direct-runtime-provider-boundary-receipts",
    operationCount: operationIndexes.length,
    attemptCount: attempts.length,
    successfulAttemptCount,
    promotionalSuccessfulAttemptCount,
    attempts,
  };
}

function validateTerminalToolOperations(value, options) {
  const operations = record(value, "runtime.terminalToolOperations");
  exactKeys(operations, "runtime.terminalToolOperations", ["kind", "operationCount", "operations", "source"]);
  if (
    operations.kind !== TUI_RELEASE_RUNTIME_TOOL_OPERATIONS_KIND ||
    operations.source !== "direct-runtime-terminal-tool-boundary-receipts" ||
    !Array.isArray(operations.operations)
  ) {
    failure("runtime.terminalToolOperations does not use the direct receipt ledger");
  }
  const seenToolCalls = new Set();
  const values = operations.operations.map((entry, index) => {
    const evidence = record(entry, `runtime.terminalToolOperations.operations[${index}]`);
    exactKeys(evidence, `runtime.terminalToolOperations.operations[${index}]`, [
      "directRuntimeReceiptSha256",
      "durationMs",
      "endedMonotonicMs",
      "operationIndex",
      "outcome",
      "protocol",
      "runtimeRunIndex",
      "startedMonotonicMs",
      "testOnly",
      "toolCallIdSha256",
      "toolName",
    ], ["modelTurnIndex"]);
    const { directRuntimeReceiptSha256: digestValue, ...directReceipt } = evidence;
    const direct = normalizedTerminalToolOperation(directReceipt, `runtime.terminalToolOperations.operations[${index}]`);
    const digest = string(digestValue, `runtime.terminalToolOperations.operations[${index}].directRuntimeReceiptSha256`);
    if (!SHA256_HEX.test(digest) || digest !== directTerminalToolOperationReceiptSha256(direct)) {
      failure("a direct terminal tool receipt digest does not bind its operation");
    }
    if (direct.operationIndex !== index + 1) {
      failure("terminal tool operation indexes are not contiguous");
    }
    if (seenToolCalls.has(direct.toolCallIdSha256)) {
      failure("a terminal tool call was replayed in the release evidence");
    }
    seenToolCalls.add(direct.toolCallIdSha256);
    if (options.origin === "live-runtime-produced" && direct.testOnly !== false) {
      failure("a live promotion candidate includes a test-only terminal tool operation");
    }
    return { ...direct, directRuntimeReceiptSha256: digest };
  });
  if (operations.operationCount !== values.length) {
    failure("runtime.terminalToolOperations count is inconsistent");
  }
  return {
    kind: TUI_RELEASE_RUNTIME_TOOL_OPERATIONS_KIND,
    source: "direct-runtime-terminal-tool-boundary-receipts",
    operationCount: values.length,
    operations: values,
  };
}

/**
 * A completed main model turn is represented by exactly one successful main-turn operation.
 * Physical retries retain that operation's turn index. Organ operations remain explicit and
 * unindexed, so the summary cannot inflate main turns or hide cognitive model usage.
 */
function observedProviderModelTurns(providerOperations) {
  const byOperation = new Map();
  for (const attempt of providerOperations.attempts) {
    const members = byOperation.get(attempt.operationIndex) ?? [];
    members.push(attempt);
    byOperation.set(attempt.operationIndex, members);
  }
  const completed = new Set();
  let maximum = null;
  for (const [operationIndex, members] of byOperation.entries()) {
    const successful = members.some((entry) => entry.outcome.status === "success");
    const indexedMembers = members.filter((entry) => entry.modelTurnIndex !== undefined);
    const indexes = new Set(indexedMembers.map((entry) => entry.modelTurnIndex));
    const roles = new Set(members.map((entry) => entry.role));
    if (roles.size !== 1) {
      failure(
        `physical provider attempts for logical operation ${operationIndex} disagree on operation role`,
        "provider_operation_role_conflict",
      );
    }
    if (indexes.size > 1) {
      failure(
        `physical provider attempts for logical operation ${operationIndex} disagree on model turn index`,
        "model_turn_binding_conflict",
      );
    }
    const role = [...roles][0];
    if (role === "organ") {
      if (indexes.size !== 0) {
        failure(
          `organ provider operation ${operationIndex} binds a main model turn`,
          "model_turn_binding_conflict",
        );
      }
      continue;
    }
    if (successful && indexes.size === 0) {
      failure(
        `main provider operation ${operationIndex} does not bind a completed model turn`,
        "model_turn_binding_missing",
      );
    }
    if (!successful && indexes.size !== 0) {
      failure(
        `failed main provider operation ${operationIndex} binds a completed model turn`,
        "model_turn_binding_conflict",
      );
    }
    if (indexes.size === 0) continue;
    const modelTurnIndex = [...indexes][0];
    const runtimeRunIndexes = new Set(indexedMembers.map((entry) => entry.runtimeRunIndex));
    if (runtimeRunIndexes.size !== 1) {
      failure(
        `logical provider operation ${operationIndex} spans runtime runs`,
        "model_turn_runtime_run_conflict",
      );
    }
    const runtimeRunIndex = [...runtimeRunIndexes][0];
    const key = `${runtimeRunIndex}:${modelTurnIndex}`;
    if (completed.has(key)) {
      failure(
        "multiple logical provider operations bind the same completed model turn",
        "model_turn_binding_duplicate",
      );
    }
    completed.add(key);
    maximum = maximum === null ? modelTurnIndex : Math.max(maximum, modelTurnIndex);
  }
  return { count: completed.size, maximum };
}

function validateObservations(value, providerOperations, terminalToolOperations, origin, evidenceKind) {
  const observation = record(value, "runtime.observations");
  exactKeys(observation, "runtime.observations", [
    "benchmarkTrials",
    "completedModelTurns",
    "completedTerminalToolOperations",
    "completedToolOperations",
    "kind",
    "maxCompletedModelTurnIndex",
    "maxCompletedProviderOperationDurationMs",
    "maxCompletedTerminalToolDurationMs",
    "maxCompletedToolDurationMs",
    "origin",
    "providerAttemptCount",
    "providerOperationCount",
    "source",
    evidenceKind === "verified-parity" ? "receiptBinding" : "executionAttestationBinding",
  ]);
  const binding = evidenceKind === "verified-parity"
    ? normalizedReceiptBinding(
      observation.receiptBinding,
      "runtime.observations.receiptBinding",
    )
    : normalizedExecutionAttestationBinding(
      observation.executionAttestationBinding,
      "runtime.observations.executionAttestationBinding",
    );
  const maxProviderDuration = Math.max(0, ...providerOperations.attempts.map((entry) => entry.durationMs));
  const maxTerminalDuration = Math.max(0, ...terminalToolOperations.operations.map((entry) => entry.durationMs));
  const observedModelTurns = observedProviderModelTurns(providerOperations);
  const completedModelTurns = integer(observation.completedModelTurns, "runtime.observations.completedModelTurns");
  const maxCompletedModelTurnIndex = observation.maxCompletedModelTurnIndex;
  if (
    completedModelTurns !== observedModelTurns.count ||
    maxCompletedModelTurnIndex !== observedModelTurns.maximum
  ) {
    failure("runtime observations model turn summary does not derive from direct provider receipts");
  }
  if (
    observation.kind !== TUI_RELEASE_RUNTIME_OBSERVATIONS_KIND ||
    observation.source !== "runtime-observed-completed-operations" ||
    observation.origin !== origin ||
    integer(observation.benchmarkTrials, "runtime.observations.benchmarkTrials", 1) !== 1 ||
    observation.providerOperationCount !== providerOperations.operationCount ||
    observation.providerAttemptCount !== providerOperations.attemptCount ||
    observation.completedTerminalToolOperations !== terminalToolOperations.operationCount ||
    observation.maxCompletedProviderOperationDurationMs !== maxProviderDuration ||
    observation.maxCompletedTerminalToolDurationMs !== maxTerminalDuration ||
    integer(observation.completedToolOperations, "runtime.observations.completedToolOperations") < terminalToolOperations.operationCount ||
    integer(observation.maxCompletedToolDurationMs, "runtime.observations.maxCompletedToolDurationMs") < maxTerminalDuration
  ) {
    failure("runtime observations do not derive from the direct provider and terminal tool ledgers");
  }
  return {
    kind: TUI_RELEASE_RUNTIME_OBSERVATIONS_KIND,
    source: "runtime-observed-completed-operations",
    origin,
    ...(evidenceKind === "verified-parity"
      ? { receiptBinding: binding }
      : { executionAttestationBinding: binding }),
    benchmarkTrials: 1,
    completedModelTurns,
    maxCompletedModelTurnIndex,
    completedToolOperations: observation.completedToolOperations,
    maxCompletedToolDurationMs: observation.maxCompletedToolDurationMs,
    completedTerminalToolOperations: terminalToolOperations.operationCount,
    maxCompletedTerminalToolDurationMs: maxTerminalDuration,
    providerOperationCount: providerOperations.operationCount,
    providerAttemptCount: providerOperations.attemptCount,
    maxCompletedProviderOperationDurationMs: maxProviderDuration,
  };
}

/** Validate and normalize the post-run artifact consumed directly by batch-drive and the gate. */
export function validateTuiReleaseRuntimeEvidence(value, options = {}) {
  const artifact = record(value, "runtime evidence");
  const agentEvidence = normalizedRuntimeAgentEvidence(artifact, "runtime evidence");
  exactKeys(artifact, "runtime evidence", [
    "kind",
    "origin",
    "phase",
    "protocol",
    "runtime",
    "source",
    agentEvidence.kind === "verified-parity" ? "agentParity" : "agentExecutionAttestation",
  ]);
  const origin = string(artifact.origin, "runtime evidence.origin");
  if (
    artifact.protocol !== TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL ||
    artifact.kind !== TUI_RELEASE_RUNTIME_EVIDENCE_KIND ||
    artifact.phase !== TUI_RELEASE_RUNTIME_EVIDENCE_PHASE ||
    artifact.source !== "runtime-observed-completed-operations" ||
    (origin !== "live-runtime-produced" && origin !== "test-fixture") ||
    (options.origin !== undefined && origin !== options.origin)
  ) {
    failure("runtime evidence protocol, kind, phase, source, or origin is wrong");
  }
  const runtimeValue = record(artifact.runtime, "runtime evidence.runtime");
  exactKeys(runtimeValue, "runtime evidence.runtime", [
    "controller",
    "observations",
    "provider",
    "providerOperations",
    "releaseGate",
    "terminalToolOperations",
    "terminalTools",
    "turns",
  ]);
  const runtime = runtimeConfiguration({
    releaseGate: runtimeValue.releaseGate,
    turns: runtimeValue.turns,
    controller: runtimeValue.controller,
    provider: runtimeValue.provider,
    terminalTools: runtimeValue.terminalTools,
  }, "runtime evidence.runtime");
  expectedRoute(runtime.provider, options);
  const providerOperations = validateProviderOperations(runtimeValue.providerOperations, runtime, { origin });
  const terminalToolOperations = validateTerminalToolOperations(runtimeValue.terminalToolOperations, { origin });
  const observations = validateObservations(
    runtimeValue.observations,
    providerOperations,
    terminalToolOperations,
    origin,
    agentEvidence.kind,
  );
  const binding = agentEvidence.kind === "verified-parity"
    ? observations.receiptBinding
    : observations.executionAttestationBinding;
  const archive = agentEvidence.value;
  if (agentEvidence.kind === "verified-parity") {
    if (
      binding.releaseProtocol !== archive.archive.release.protocol ||
      binding.releaseTarget !== archive.archive.release.target ||
      binding.releaseAttemptId !== archive.archive.release.attemptId ||
      binding.releaseTaskBindingSha256 !== archive.archive.release.taskBindingSha256 ||
      binding.runId !== archive.archive.run.runId ||
      binding.taskId !== archive.archive.run.taskId ||
      binding.taskAttemptId !== archive.archive.run.taskAttemptId ||
      binding.receiptFingerprint !== archive.receiptFingerprint
    ) {
      failure("runtime observation receipt binding does not match the alpha parity receipt archive");
    }
  } else if (
    binding.releaseProtocol !== archive.release.protocol ||
    binding.releaseTarget !== archive.release.target ||
    binding.releaseAttemptId !== archive.release.attemptId ||
    binding.releaseTaskBindingSha256 !== archive.release.taskBindingSha256 ||
    binding.runId !== archive.run.runId ||
    binding.taskId !== archive.run.taskId ||
    binding.taskAttemptId !== archive.run.taskAttemptId ||
    binding.executionFingerprint !== archive.executionFingerprint
  ) {
    failure("runtime observation execution attestation binding does not match the execution archive");
  }
  if (
    (options.taskId !== undefined && binding.taskId !== options.taskId) ||
    (options.taskBindingSha256 !== undefined &&
      binding.releaseTaskBindingSha256 !== options.taskBindingSha256)
  ) {
    failure("runtime observation receipt binding does not match the gate-selected benchmark task");
  }
  const successfulMainTurnAttempt = providerOperations.attempts.some((attempt) =>
    attempt.role === "main-turn" &&
    attempt.outcome.status === "success" &&
    attempt.outcome.modelVisibleOutput &&
    (origin !== "live-runtime-produced" || attempt.testOnly === false)
  );
  if (
    origin === "live-runtime-produced" &&
    (providerOperations.promotionalSuccessfulAttemptCount < 1 || !successfulMainTurnAttempt)
  ) {
    failure("runtime evidence has no direct successful model-visible OAuth provider attempt");
  }
  if (
    origin === "test-fixture" &&
    (providerOperations.successfulAttemptCount < 1 || !successfulMainTurnAttempt)
  ) {
    failure("test runtime evidence has no direct successful provider attempt");
  }
  return {
    protocol: TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL,
    kind: TUI_RELEASE_RUNTIME_EVIDENCE_KIND,
    phase: TUI_RELEASE_RUNTIME_EVIDENCE_PHASE,
    source: "runtime-observed-completed-operations",
    origin,
    runtime: {
      ...runtime,
      providerOperations,
      terminalToolOperations,
      observations,
    },
    ...(agentEvidence.kind === "verified-parity"
      ? { agentParity: agentEvidence.value }
      : { agentExecutionAttestation: agentEvidence.value }),
  };
}

import {
  TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL,
  createTuiReleaseRuntimeConfigWitness,
  createTuiReleaseRuntimeEvidence,
  sha256TuiReleaseRuntimeJson,
} from "../../../../packages/cli/src/chat/tui/release-runtime-evidence.js";
import { RELEASE_EFFORT, RELEASE_MODEL } from "./release-model-policy.mjs";

const EXECUTED_VERIFIER_LABEL = "com.futureagi.omega.executed-verifier";
const EXECUTED_VERIFIER_ATTEMPT_LABEL = "com.futureagi.omega.executed-verifier-attempt";
const EXECUTED_VERIFIER_CONTAINER_LABEL = "com.futureagi.omega.executed-verifier-container";

function route(accountBindingSha256) {
  return {
    backend: "openai",
    provider: "openai",
    providerId: RELEASE_MODEL,
    model: RELEASE_MODEL,
    reasoningEffort: RELEASE_EFFORT,
    authMode: "oauth",
    oauthAccountBinding: `sha256:${accountBindingSha256}`,
  };
}

function runtime(accountBindingSha256) {
  return {
    releaseGate: true,
    turns: { unbounded: true, maxTurns: null },
    controller: { progressWatchdog: "none", continuationCap: "none" },
    provider: route(accountBindingSha256),
    terminalTools: { defaultTimeoutMs: 0, unbounded: true, hardIsolationProven: true },
  };
}

function archivalParityFixture(taskId, taskBindingSha256) {
  const composition = {
    protocol: "omega-alpha-runtime-composition-reference/v1",
    profileId: "alpha-parity-v1",
    compositionFingerprint: "1".repeat(64),
    executedVerification: {
      isolationUnavailable: "block",
      verifierImplementationId: "omega-core-docker-workspace-snapshot/v1",
    },
  };
  const attemptNonce = "fixture-verifier-attempt";
  const containerNonce = "fixture-verifier-container";
  const containerId = "2".repeat(64);
  const requirementEvidence = [{
    requirement: "fixture verifier requirement",
    status: "verified",
    checkId: "fixture-check",
  }];
  const verifier = {
    attemptId: attemptNonce,
    isolation: {
      implementationId: composition.executedVerification.verifierImplementationId,
      imageId: `sha256:${"3".repeat(64)}`,
      containerId,
      attemptNonce,
      containerNonce,
      labels: {
        [EXECUTED_VERIFIER_LABEL]: "true",
        [EXECUTED_VERIFIER_ATTEMPT_LABEL]: attemptNonce,
        [EXECUTED_VERIFIER_CONTAINER_LABEL]: containerNonce,
      },
      workspaceBindHash: "4".repeat(64),
    },
    startedAtMs: 2,
    endedAtMs: 9,
    outcome: "verified",
    result: {
      status: "verified",
      requirementEvidence,
      requirementEvidenceHash: sha256TuiReleaseRuntimeJson(requirementEvidence),
    },
    operations: { count: 1, commandCount: 1, failedCount: 0 },
    // Container cleanup is observed before the verifier-attempt wrapper finishes.
    cleanup: { identity: containerId, completedAtMs: 8, outcome: "completed" },
  };
  const archiveBody = {
    protocol: "omega-alpha-parity-receipt/v4",
    release: {
      protocol: "omega-alpha-parity-release-attempt/v1",
      target: "terminal-bench-v2",
      attemptId: "fixture-release-attempt",
      taskId,
      taskBindingSha256,
    },
    composition,
    run: {
      runId: "fixture-run",
      taskId,
      taskAttemptId: "fixture-task-attempt",
      startedAtMs: 1,
      endedAtMs: 10,
      outcome: "completed",
    },
    verifier,
  };
  const archive = {
    ...archiveBody,
    receiptFingerprint: sha256TuiReleaseRuntimeJson(archiveBody),
  };
  return {
    receiptProtocol: archive.protocol,
    receiptFingerprint: archive.receiptFingerprint,
    profileId: composition.profileId,
    compositionFingerprint: composition.compositionFingerprint,
    archiveSha256: sha256TuiReleaseRuntimeJson(archive),
    successfulAgentTaskRuns: 1,
    archive,
  };
}

function archivalExecutionAttestationFixture(taskId, taskBindingSha256, emptyRequirementEvidence) {
  const composition = {
    protocol: "omega-alpha-runtime-composition-reference/v1",
    profileId: "alpha-parity-v1",
    compositionFingerprint: "1".repeat(64),
    executedVerification: {
      isolationUnavailable: "block",
      verifierImplementationId: "omega-core-docker-workspace-snapshot/v1",
    },
  };
  const attemptNonce = "fixture-verifier-attempt";
  const containerNonce = "fixture-verifier-container";
  const containerId = "2".repeat(64);
  const requirementEvidence = emptyRequirementEvidence
    ? []
    : [{
        requirement: "fixture behavior is visible only to the independent official grader",
        status: "unverified",
      }];
  const verifier = {
    attemptId: attemptNonce,
    isolation: {
      implementationId: composition.executedVerification.verifierImplementationId,
      imageId: `sha256:${"3".repeat(64)}`,
      containerId,
      attemptNonce,
      containerNonce,
      labels: {
        [EXECUTED_VERIFIER_LABEL]: "true",
        [EXECUTED_VERIFIER_ATTEMPT_LABEL]: attemptNonce,
        [EXECUTED_VERIFIER_CONTAINER_LABEL]: containerNonce,
      },
      workspaceBindHash: "4".repeat(64),
    },
    startedAtMs: 2,
    endedAtMs: 9,
    outcome: "completed",
    result: {
      status: "unverified",
      withheldReason: emptyRequirementEvidence
        ? "no_public_requirement_evidence"
        : "no_verified_public_requirement_evidence",
      requirementEvidence,
      requirementEvidenceHash: sha256TuiReleaseRuntimeJson(requirementEvidence),
    },
    operations: { count: 1, commandCount: 1, failedCount: 0 },
    cleanup: { identity: containerId, completedAtMs: 8, outcome: "completed" },
  };
  const body = {
    protocol: "omega-alpha-parity-execution-attestation/v2",
    release: {
      protocol: "omega-alpha-parity-release-attempt/v1",
      target: "terminal-bench-v2",
      attemptId: "fixture-release-attempt",
      taskId,
      taskBindingSha256,
    },
    composition,
    run: {
      runId: "fixture-run",
      taskId,
      taskAttemptId: "fixture-task-attempt",
      startedAtMs: 1,
      endedAtMs: 10,
      outcome: "completed",
    },
    verifier,
  };
  return {
    ...body,
    executionFingerprint: sha256TuiReleaseRuntimeJson(body),
  };
}

/**
 * Test-only serialized evidence. It deliberately has `origin: test-fixture`; production gate
 * validation must reject it, and it never passes through the live receipt writer.
 */
export function createNonPromotableRuntimeEvidenceFixture({
  accountBindingSha256,
  operationCount = 1,
  organOperationCount = 0,
  failedFirstAttempt = true,
  providerDurationMs = 50,
  firstProviderDurationMs = 25,
  terminalToolDurationMs = 10,
  includeTerminalTool = true,
  completedModelTurns = operationCount,
  maxCompletedModelTurnIndex = operationCount,
  taskId = "omega-code-worker-release",
  taskBindingSha256 = "6".repeat(64),
  executionAttestation = false,
  emptyExecutionRequirementEvidence = false,
} = {}) {
  if (typeof accountBindingSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(accountBindingSha256)) {
    throw new Error("test fixture requires a SHA-256 OAuth account binding");
  }
  if (!Number.isInteger(operationCount) || operationCount < 1) {
    throw new Error("test fixture requires at least one provider operation");
  }
  if (!Number.isInteger(organOperationCount) || organOperationCount < 0) {
    throw new Error("test fixture requires a non-negative organ operation count");
  }
  if (typeof taskId !== "string" || taskId.trim().length === 0 || !/^[a-f0-9]{64}$/u.test(taskBindingSha256)) {
    throw new Error("test fixture requires a canonical task binding");
  }
  let time = 100;
  let attemptIndex = 1;
  const attempts = [];
  for (let operationIndex = 1; operationIndex <= operationCount; operationIndex += 1) {
    const attemptsForOperation = failedFirstAttempt && operationIndex === 1 ? 2 : 1;
    for (let attemptInOperation = 1; attemptInOperation <= attemptsForOperation; attemptInOperation += 1) {
      const failed = attemptsForOperation === 2 && attemptInOperation === 1;
      const durationMs = failed ? firstProviderDurationMs : providerDurationMs;
      const startedMonotonicMs = time;
      time += durationMs;
      attempts.push({
        protocol: "omega-tui-direct-provider-operation/v2",
        operationIndex,
        attemptIndex,
        attemptInOperation,
        benchmarkTrialIndex: 1,
        runtimeRunIndex: 1,
        role: "main-turn",
        modelTurnIndex: operationIndex,
        operation: "generate",
        physicalProviderId: RELEASE_MODEL,
        configured: route(accountBindingSha256),
        startedMonotonicMs,
        endedMonotonicMs: time,
        durationMs,
        outcome: failed
          ? { status: "failure", failureClass: "transport", modelVisibleOutput: false }
          : { status: "success", modelVisibleOutput: true },
        testOnly: true,
      });
      attemptIndex += 1;
      time += 1;
    }
  }
  for (let organIndex = 1; organIndex <= organOperationCount; organIndex += 1) {
    const operationIndex = operationCount + organIndex;
    const startedMonotonicMs = time;
    time += providerDurationMs;
    attempts.push({
      protocol: "omega-tui-direct-provider-operation/v2",
      operationIndex,
      attemptIndex,
      attemptInOperation: 1,
      benchmarkTrialIndex: 1,
      runtimeRunIndex: 1,
      role: "organ",
      operation: "generate",
      physicalProviderId: RELEASE_MODEL,
      configured: route(accountBindingSha256),
      startedMonotonicMs,
      endedMonotonicMs: time,
      durationMs: providerDurationMs,
      outcome: { status: "success", modelVisibleOutput: true },
      testOnly: true,
    });
    attemptIndex += 1;
    time += 1;
  }
  const terminalToolOperations = includeTerminalTool
    ? [{
        protocol: "omega-tui-direct-terminal-tool-operation/v1",
        operationIndex: 1,
        runtimeRunIndex: 1,
        modelTurnIndex: 1,
        toolCallIdSha256: "5".repeat(64),
        toolName: "terminal.exec",
        startedMonotonicMs: time,
        endedMonotonicMs: time + terminalToolDurationMs,
        durationMs: terminalToolDurationMs,
        outcome: "success",
        testOnly: true,
      }]
    : [];
  const agentEvidence = executionAttestation
    ? archivalExecutionAttestationFixture(
        taskId,
        taskBindingSha256,
        emptyExecutionRequirementEvidence,
      )
    : archivalParityFixture(taskId, taskBindingSha256);
  return createTuiReleaseRuntimeEvidence({
    origin: "test-fixture",
    runtime: runtime(accountBindingSha256),
    observation: {
      ...(executionAttestation
        ? {
            executionAttestationBinding: {
              protocol: TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL,
              releaseProtocol: agentEvidence.release.protocol,
              releaseTarget: agentEvidence.release.target,
              releaseAttemptId: agentEvidence.release.attemptId,
              releaseTaskBindingSha256: agentEvidence.release.taskBindingSha256,
              runId: agentEvidence.run.runId,
              taskId: agentEvidence.run.taskId,
              taskAttemptId: agentEvidence.run.taskAttemptId,
              executionFingerprint: agentEvidence.executionFingerprint,
            },
          }
        : {
            receiptBinding: {
              protocol: "omega-tui-release-receipt-binding/v2",
              releaseProtocol: agentEvidence.archive.release.protocol,
              releaseTarget: agentEvidence.archive.release.target,
              releaseAttemptId: agentEvidence.archive.release.attemptId,
              releaseTaskBindingSha256: agentEvidence.archive.release.taskBindingSha256,
              runId: agentEvidence.archive.run.runId,
              taskId: agentEvidence.archive.run.taskId,
              taskAttemptId: agentEvidence.archive.run.taskAttemptId,
              receiptFingerprint: agentEvidence.receiptFingerprint,
            },
          }),
      benchmarkTrials: 1,
      completedModelTurns,
      maxCompletedModelTurnIndex,
      completedToolOperations: terminalToolOperations.length,
      maxCompletedToolDurationMs: terminalToolOperations.reduce(
        (maximum, operation) => Math.max(maximum, operation.durationMs),
        0,
      ),
      completedTerminalToolOperations: terminalToolOperations.length,
      maxCompletedTerminalToolDurationMs: terminalToolOperations.reduce(
        (maximum, operation) => Math.max(maximum, operation.durationMs),
        0,
      ),
      providerOperations: { attempts },
      terminalToolOperations: { operations: terminalToolOperations },
    },
    ...(executionAttestation
      ? { agentExecutionAttestation: agentEvidence }
      : { agentParity: agentEvidence }),
  });
}

export function createNonPromotableRuntimeConfigFixture(accountBindingSha256) {
  return createTuiReleaseRuntimeConfigWitness({ runtime: runtime(accountBindingSha256) });
}

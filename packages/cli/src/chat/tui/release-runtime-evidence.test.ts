import { describe, expect, it } from "vitest";
import {
  TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL,
  TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL,
  createTuiReleaseRuntimeEvidence,
  sha256TuiReleaseRuntimeJson,
  tuiReleaseRuntimeEvidenceValidationFailureCode,
  validateTuiReleaseRuntimeEvidence,
} from "./release-runtime-evidence.js";

const EXECUTED_VERIFIER_LABEL = "com.futureagi.omega.executed-verifier";
const EXECUTED_VERIFIER_ATTEMPT_LABEL = "com.futureagi.omega.executed-verifier-attempt";
const EXECUTED_VERIFIER_CONTAINER_LABEL = "com.futureagi.omega.executed-verifier-container";
const TASK_ID = "terminal-bench-2-1-cobol-modernization";
const TASK_BINDING = "a".repeat(64);
const CONTAINER_ID = "b".repeat(64);

function route() {
  return {
    backend: "openai",
    provider: "openai",
    providerId: "gpt-5.6-terra",
    model: "gpt-5.6-terra",
    reasoningEffort: "xhigh",
    authMode: "oauth",
    oauthAccountBinding: `sha256:${"c".repeat(64)}`,
  };
}

function runtime() {
  return {
    releaseGate: true,
    turns: { unbounded: true, maxTurns: null },
    controller: { progressWatchdog: "none", continuationCap: "none" },
    provider: route(),
    terminalTools: { defaultTimeoutMs: 0, unbounded: true, hardIsolationProven: true },
  };
}

function providerOperation() {
  return {
    protocol: "omega-tui-direct-provider-operation/v2",
    operationIndex: 1,
    attemptIndex: 1,
    attemptInOperation: 1,
    benchmarkTrialIndex: 1,
    runtimeRunIndex: 1,
    role: "main-turn",
    modelTurnIndex: 1,
    operation: "generate",
    physicalProviderId: "gpt-5.6-terra",
    configured: route(),
    startedMonotonicMs: 100,
    endedMonotonicMs: 110,
    durationMs: 10,
    outcome: { status: "success", modelVisibleOutput: true },
    testOnly: true,
  };
}

function observation(binding: Record<string, string>, bindingField: "receiptBinding" | "executionAttestationBinding") {
  return {
    [bindingField]: binding,
    benchmarkTrials: 1,
    completedModelTurns: 1,
    maxCompletedModelTurnIndex: 1,
    completedToolOperations: 0,
    maxCompletedToolDurationMs: 0,
    completedTerminalToolOperations: 0,
    maxCompletedTerminalToolDurationMs: 0,
    providerOperations: { attempts: [providerOperation()] },
    terminalToolOperations: { operations: [] },
  };
}

function composition() {
  return {
    protocol: "omega-alpha-runtime-composition-reference/v1",
    profileId: "alpha-parity-v1",
    compositionFingerprint: "d".repeat(64),
    executedVerification: {
      isolationUnavailable: "block",
      verifierImplementationId: "omega-core-docker-workspace-snapshot/v1",
    },
  };
}

function release() {
  return {
    protocol: "omega-alpha-parity-release-attempt/v1",
    target: "terminal-bench-v2",
    attemptId: "release-attempt-1",
    taskId: TASK_ID,
    taskBindingSha256: TASK_BINDING,
  };
}

function run() {
  return {
    runId: "run-1",
    taskId: TASK_ID,
    taskAttemptId: "task-attempt-1",
    startedAtMs: 1,
    endedAtMs: 10,
    outcome: "completed",
  };
}

function verifier(result: Record<string, unknown>, outcome: "verified" | "completed") {
  const attemptNonce = "verifier-attempt-1";
  const containerNonce = "verifier-container-1";
  return {
    attemptId: attemptNonce,
    isolation: {
      implementationId: "omega-core-docker-workspace-snapshot/v1",
      imageId: `sha256:${"e".repeat(64)}`,
      containerId: CONTAINER_ID,
      attemptNonce,
      containerNonce,
      labels: {
        [EXECUTED_VERIFIER_LABEL]: "true",
        [EXECUTED_VERIFIER_ATTEMPT_LABEL]: attemptNonce,
        [EXECUTED_VERIFIER_CONTAINER_LABEL]: containerNonce,
      },
      workspaceBindHash: "f".repeat(64),
    },
    startedAtMs: 2,
    endedAtMs: 9,
    outcome,
    result,
    operations: { count: 1, commandCount: 1, failedCount: 0 },
    cleanup: { identity: CONTAINER_ID, completedAtMs: 8, outcome: "completed" },
  };
}

function parityFixture() {
  const requirementEvidence = [{
    requirement: "the public verifier checked the output",
    status: "verified",
    checkId: "public-check",
  }];
  const body = {
    protocol: "omega-alpha-parity-receipt/v4",
    release: release(),
    composition: composition(),
    run: run(),
    verifier: verifier({
      status: "verified",
      requirementEvidence,
      requirementEvidenceHash: sha256TuiReleaseRuntimeJson(requirementEvidence),
    }, "verified"),
  };
  const archive = {
    ...body,
    receiptFingerprint: sha256TuiReleaseRuntimeJson(body),
  };
  return {
    receiptProtocol: archive.protocol,
    receiptFingerprint: archive.receiptFingerprint,
    profileId: archive.composition.profileId,
    compositionFingerprint: archive.composition.compositionFingerprint,
    archiveSha256: sha256TuiReleaseRuntimeJson(archive),
    successfulAgentTaskRuns: 1,
    archive,
  };
}

function executionAttestationFixture(
  requirementEvidence = [
    { requirement: "a public check passed", status: "verified" },
    { requirement: "a public check failed", status: "failed" },
    { requirement: "reference behavior could not be executed", status: "unverified" },
  ],
  withheldReason = "incomplete_public_requirement_evidence",
) {
  const body = {
    protocol: "omega-alpha-parity-execution-attestation/v2",
    release: release(),
    composition: composition(),
    run: run(),
    verifier: verifier({
      status: "unverified",
      withheldReason,
      requirementEvidence,
      requirementEvidenceHash: sha256TuiReleaseRuntimeJson(requirementEvidence),
    }, "completed"),
  };
  return {
    ...body,
    executionFingerprint: sha256TuiReleaseRuntimeJson(body),
  };
}

function receiptBinding(parity: ReturnType<typeof parityFixture>) {
  return {
    protocol: "omega-tui-release-receipt-binding/v2",
    releaseProtocol: parity.archive.release.protocol,
    releaseTarget: parity.archive.release.target,
    releaseAttemptId: parity.archive.release.attemptId,
    releaseTaskBindingSha256: parity.archive.release.taskBindingSha256,
    runId: parity.archive.run.runId,
    taskId: parity.archive.run.taskId,
    taskAttemptId: parity.archive.run.taskAttemptId,
    receiptFingerprint: parity.receiptFingerprint,
  };
}

function executionAttestationBinding(attestation: ReturnType<typeof executionAttestationFixture>) {
  return {
    protocol: TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL,
    releaseProtocol: attestation.release.protocol,
    releaseTarget: attestation.release.target,
    releaseAttemptId: attestation.release.attemptId,
    releaseTaskBindingSha256: attestation.release.taskBindingSha256,
    runId: attestation.run.runId,
    taskId: attestation.run.taskId,
    taskAttemptId: attestation.run.taskAttemptId,
    executionFingerprint: attestation.executionFingerprint,
  };
}

function rehashExecutionAttestation(attestation: any) {
  const { executionFingerprint: _discarded, ...body } = attestation;
  return {
    ...body,
    executionFingerprint: sha256TuiReleaseRuntimeJson(body),
  };
}

function runtimeEvidenceForExecutionAttestation(attestation: any) {
  return {
    origin: "test-fixture" as const,
    runtime: runtime(),
    observation: observation(
      executionAttestationBinding(attestation),
      "executionAttestationBinding",
    ),
    agentExecutionAttestation: attestation,
  };
}

describe("TUI release runtime evidence v4", () => {
  it("keeps the strict v4 parity receipt path intact", () => {
    const agentParity = parityFixture();
    const artifact = createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observation(receiptBinding(agentParity), "receiptBinding"),
      agentParity,
    });

    const normalized = validateTuiReleaseRuntimeEvidence(artifact, {
      origin: "test-fixture",
      taskId: TASK_ID,
      taskBindingSha256: TASK_BINDING,
    });
    if (!("agentParity" in normalized) || !("receiptBinding" in normalized.runtime.observations)) {
      throw new Error("strict parity normalization did not preserve its discriminant");
    }
    const strict = normalized as any;

    expect(normalized.protocol).toBe(TUI_RELEASE_RUNTIME_EVIDENCE_PROTOCOL);
    expect(strict.agentParity.receiptProtocol).toBe("omega-alpha-parity-receipt/v4");
    expect("agentExecutionAttestation" in normalized).toBe(false);
    expect(strict.runtime.observations.receiptBinding.receiptFingerprint).toBe(
      agentParity.receiptFingerprint,
    );
  });

  it("serializes and normalizes an isolated unverified execution without implying quality", () => {
    const agentExecutionAttestation = executionAttestationFixture();
    const artifact = createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observation(
        executionAttestationBinding(agentExecutionAttestation),
        "executionAttestationBinding",
      ),
      agentExecutionAttestation,
    });

    const normalized = validateTuiReleaseRuntimeEvidence(artifact, { origin: "test-fixture" });
    if (
      !("agentExecutionAttestation" in normalized) ||
      !("executionAttestationBinding" in normalized.runtime.observations)
    ) {
      throw new Error("execution attestation normalization did not preserve its discriminant");
    }
    const unverified = normalized as any;

    expect(Object.keys(artifact).sort()).toEqual([
      "agentExecutionAttestation",
      "kind",
      "origin",
      "phase",
      "protocol",
      "runtime",
      "source",
    ]);
    expect(unverified.agentExecutionAttestation.verifier.outcome).toBe("completed");
    expect(unverified.agentExecutionAttestation.verifier.result.status).toBe("unverified");
    expect(unverified.agentExecutionAttestation.verifier.result.requirementEvidence.map((entry: any) => entry.status))
      .toEqual(["verified", "failed", "unverified"]);
    expect(unverified.runtime.observations.executionAttestationBinding.executionFingerprint).toBe(
      agentExecutionAttestation.executionFingerprint,
    );
    expect("agentParity" in normalized).toBe(false);
  });

  it("keeps successful organ operations in the ledger without counting them as main turns", () => {
    const agentParity = parityFixture();
    const organOperation: Record<string, unknown> = {
      ...providerOperation(),
      operationIndex: 2,
      attemptIndex: 2,
      role: "organ",
      startedMonotonicMs: 111,
      endedMonotonicMs: 121,
    };
    delete organOperation.modelTurnIndex;
    const observed = observation(receiptBinding(agentParity), "receiptBinding");
    observed.providerOperations.attempts.push(organOperation as ReturnType<typeof providerOperation>);
    const artifact = createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observed,
      agentParity,
    });

    expect(validateTuiReleaseRuntimeEvidence(artifact)).toMatchObject({
      runtime: {
        providerOperations: {
          operationCount: 2,
          successfulAttemptCount: 2,
          attempts: [
            { role: "main-turn", modelTurnIndex: 1 },
            { role: "organ" },
          ],
        },
        observations: { completedModelTurns: 1, maxCompletedModelTurnIndex: 1 },
      },
    });
  });

  it("returns bounded validation codes for missing and duplicate main-turn bindings", () => {
    const agentParity = parityFixture();
    const unbound = providerOperation() as Record<string, unknown>;
    delete unbound.modelTurnIndex;
    const unboundObservation = observation(receiptBinding(agentParity), "receiptBinding");
    unboundObservation.completedModelTurns = 0;
    unboundObservation.maxCompletedModelTurnIndex = null as never;
    unboundObservation.providerOperations.attempts = [unbound as ReturnType<typeof providerOperation>];
    const unboundArtifact = createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: unboundObservation,
      agentParity,
    });
    try {
      validateTuiReleaseRuntimeEvidence(unboundArtifact);
      throw new Error("expected missing model-turn binding to fail");
    } catch (error) {
      expect(tuiReleaseRuntimeEvidenceValidationFailureCode(error)).toBe("model_turn_binding_missing");
    }

    const duplicateObservation = observation(receiptBinding(agentParity), "receiptBinding");
    duplicateObservation.providerOperations.attempts.push({
      ...providerOperation(),
      operationIndex: 2,
      attemptIndex: 2,
      startedMonotonicMs: 111,
      endedMonotonicMs: 121,
    });
    const duplicateArtifact = createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: duplicateObservation,
      agentParity,
    });
    try {
      validateTuiReleaseRuntimeEvidence(duplicateArtifact);
      throw new Error("expected duplicate model-turn binding to fail");
    } catch (error) {
      expect(tuiReleaseRuntimeEvidenceValidationFailureCode(error)).toBe("model_turn_binding_duplicate");
    }
  });

  it("accepts a replay-safe retry sequence for one bound main turn", () => {
    const agentParity = parityFixture();
    const observed = observation(receiptBinding(agentParity), "receiptBinding");
    observed.providerOperations.attempts = [
      {
        ...providerOperation(),
        endedMonotonicMs: 105,
        durationMs: 5,
        outcome: { status: "failure", failureClass: "transport", modelVisibleOutput: false } as any,
      },
      {
        ...providerOperation(),
        attemptIndex: 2,
        attemptInOperation: 2,
        startedMonotonicMs: 106,
        endedMonotonicMs: 116,
      },
    ];
    const artifact = createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observed,
      agentParity,
    });

    expect(validateTuiReleaseRuntimeEvidence(artifact)).toMatchObject({
      runtime: {
        providerOperations: { operationCount: 1, attemptCount: 2, successfulAttemptCount: 1 },
        observations: { completedModelTurns: 1 },
      },
    });
  });

  it("rejects ambiguous roots and mismatched execution-attestation evidence", () => {
    const agentParity = parityFixture();
    const agentExecutionAttestation = executionAttestationFixture();
    const artifact = createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observation(
        executionAttestationBinding(agentExecutionAttestation),
        "executionAttestationBinding",
      ),
      agentExecutionAttestation,
    });
    const both = { ...artifact, agentParity };
    expect(() => validateTuiReleaseRuntimeEvidence(both)).toThrow(
      /exactly one of agentParity or agentExecutionAttestation/i,
    );

    const mismatchedBinding = structuredClone(artifact);
    if (!("executionAttestationBinding" in mismatchedBinding.runtime.observations)) {
      throw new Error("execution attestation fixture has no execution binding");
    }
    (mismatchedBinding as any).runtime.observations.executionAttestationBinding.executionFingerprint = "0".repeat(64);
    expect(() => validateTuiReleaseRuntimeEvidence(mismatchedBinding)).toThrow(
      /execution attestation binding does not match/i,
    );

    const inconsistent = executionAttestationFixture(
      [{ requirement: "one public check passed", status: "verified" }],
      "no_verified_public_requirement_evidence",
    );
    expect(() => createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observation(
        executionAttestationBinding(inconsistent),
        "executionAttestationBinding",
      ),
      agentExecutionAttestation: inconsistent,
    })).toThrow(/execution attestation is not an exact runtime-issued alpha execution archive/i);

    const verifiedOnly = executionAttestationFixture(
      [{ requirement: "the public verifier checked everything", status: "verified" }],
      "incomplete_public_requirement_evidence",
    );
    expect(() => createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observation(
        executionAttestationBinding(verifiedOnly),
        "executionAttestationBinding",
      ),
      agentExecutionAttestation: verifiedOnly,
    })).toThrow(/execution attestation is not an exact runtime-issued alpha execution archive/i);

    const empty = executionAttestationFixture([], "no_public_requirement_evidence");
    expect(createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observation(
        executionAttestationBinding(empty),
        "executionAttestationBinding",
      ),
      agentExecutionAttestation: empty,
    })).toMatchObject({
      agentExecutionAttestation: {
        protocol: "omega-alpha-parity-execution-attestation/v2",
        verifier: {
          result: {
            status: "unverified",
            withheldReason: "no_public_requirement_evidence",
            requirementEvidence: [],
          },
        },
      },
    });

    const emptyWithWrongReason = executionAttestationFixture([], "no_verified_public_requirement_evidence");
    expect(() => createTuiReleaseRuntimeEvidence({
      origin: "test-fixture",
      runtime: runtime(),
      observation: observation(
        executionAttestationBinding(emptyWithWrongReason),
        "executionAttestationBinding",
      ),
      agentExecutionAttestation: emptyWithWrongReason,
    })).toThrow(/execution attestation is not an exact runtime-issued alpha execution archive/i);
  });

  it("rejects stale, malformed, and reason-inconsistent v2 execution archives", () => {
    const staleV1 = rehashExecutionAttestation({
      ...executionAttestationFixture(),
      protocol: "omega-alpha-parity-execution-attestation/v1",
    });
    expect(() => createTuiReleaseRuntimeEvidence(
      runtimeEvidenceForExecutionAttestation(staleV1),
    )).toThrow(/execution attestation is not an exact runtime-issued alpha execution archive/i);

    const nonemptyNoPublic = executionAttestationFixture(
      [{ requirement: "a public check was not verified", status: "unverified" }],
      "no_public_requirement_evidence",
    );
    expect(() => createTuiReleaseRuntimeEvidence(
      runtimeEvidenceForExecutionAttestation(nonemptyNoPublic),
    )).toThrow(/execution attestation is not an exact runtime-issued alpha execution archive/i);

    const emptyIncomplete = executionAttestationFixture([], "incomplete_public_requirement_evidence");
    expect(() => createTuiReleaseRuntimeEvidence(
      runtimeEvidenceForExecutionAttestation(emptyIncomplete),
    )).toThrow(/execution attestation is not an exact runtime-issued alpha execution archive/i);

    const badEvidenceHash = structuredClone(executionAttestationFixture()) as any;
    badEvidenceHash.verifier.result.requirementEvidenceHash = "0".repeat(64);
    expect(() => createTuiReleaseRuntimeEvidence(
      runtimeEvidenceForExecutionAttestation(rehashExecutionAttestation(badEvidenceHash)),
    )).toThrow(/execution attestation is not an exact runtime-issued alpha execution archive/i);

    const staleFingerprint = structuredClone(executionAttestationFixture()) as any;
    staleFingerprint.executionFingerprint = "0".repeat(64);
    expect(() => createTuiReleaseRuntimeEvidence(
      runtimeEvidenceForExecutionAttestation(staleFingerprint),
    )).toThrow(/execution attestation is not an exact runtime-issued alpha execution archive/i);

    const missingEvidence = structuredClone(executionAttestationFixture()) as any;
    delete missingEvidence.verifier.result.requirementEvidence;
    expect(() => createTuiReleaseRuntimeEvidence(
      runtimeEvidenceForExecutionAttestation(rehashExecutionAttestation(missingEvidence)),
    )).toThrow(/requirementEvidence|execution attestation/i);

    const nullEvidence = structuredClone(executionAttestationFixture()) as any;
    nullEvidence.verifier.result.requirementEvidence = null;
    expect(() => createTuiReleaseRuntimeEvidence(
      runtimeEvidenceForExecutionAttestation(rehashExecutionAttestation(nullEvidence)),
    )).toThrow(/requirementEvidence|execution attestation/i);

    const extraField = structuredClone(executionAttestationFixture()) as any;
    extraField.verifier.result.unexpected = true;
    expect(() => createTuiReleaseRuntimeEvidence(
      runtimeEvidenceForExecutionAttestation(rehashExecutionAttestation(extraField)),
    )).toThrow(/execution attestation/i);
  });
});

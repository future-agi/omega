import { describe, expect, it } from "vitest";
import {
  createOmegaCodeWorkerPrototypeProof,
  createOmegaDelegatedWorkArtifactRecord,
  omegaCodeWorkerPrototypeProofToJson
} from "@omega/core";
import {
  codeWorkerProofReleaseEvidence,
  codeWorkerProofReleaseEvidencePacket
} from "./code-worker-proof-persistence.js";
import {
  codeWorkerPrototypeReadinessPacket,
  type CodeWorkerPrototypeReadinessRequirementFlags
} from "./code-worker-prototype-readiness-persistence.js";

describe("code-worker prototype readiness persistence helpers", () => {
  it("does not build a readiness packet without an output path", () => {
    expect(codeWorkerPrototypeReadinessPacket({
      generatedAt: "2026-06-05T00:00:00.000Z",
      baseDir: "/workspace",
      sessionId: "session-1",
      transport: "file",
      codeWorkerProof: prototypeProofJson(),
      proofPassed: true,
      storePath: ".omega/delegated-work.json",
      mailboxStorePath: ".omega/agent-mailboxes.json",
      patchIntegration: {},
      requirements: requirementFlags()
    })).toEqual({});
  });

  it("builds local readiness JSON, summary, and release-gate command packets", () => {
    const proof = prototypeProof();
    const proofJson = omegaCodeWorkerPrototypeProofToJson(proof);
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: "proof-record",
      artifact: proof
    });
    const proofReleaseEvidence = codeWorkerProofReleaseEvidence(record);
    const packet = codeWorkerPrototypeReadinessPacket({
      prototypeReadinessPath: ".omega/no-ui-prototype-readiness.json",
      prototypeReadinessId: "readiness-1",
      generatedAt: "2026-06-05T00:00:00.000Z",
      baseDir: "/workspace",
      sessionId: "session-1",
      transport: "file",
      codeWorkerProof: proofJson,
      proofPassed: true,
      proofReleaseEvidence: codeWorkerProofReleaseEvidencePacket({
        proofRecord: record,
        proofReleaseEvidence
      }),
      codeWorkerProofPath: ".omega/code-worker-proof.json",
      proofReleaseEvidencePath: ".omega/code-worker-proof-release-evidence.json",
      storePath: ".omega/delegated-work.json",
      mailboxStorePath: ".omega/agent-mailboxes.json",
      proofRecordId: "proof-record",
      proofSource: "omega-cli:test-proof",
      proofTags: ["prototype", "prototype"],
      patchIntegration: {
        capturedPatchRecordRefs: ["omega://delegated-work-artifact-records/patch-record"]
      },
      requirements: requirementFlags({ requirePatchIntegration: true }),
      releaseServerUrl: "http://release.local",
      releaseServerApiKeyEnv: "OMEGA_RELEASE_TOKEN"
    });

    expect(packet.readinessJson).toMatchObject({
      protocol: "omega-no-ui-prototype-readiness/v0",
      readinessId: "readiness-1",
      metadata: expect.objectContaining({
        source: "omega-no-ui-prototype",
        requireCodeWorkerPatchIntegrationReady: true
      })
    });
    expect(packet.readinessSummary).toMatchObject({
      readinessId: "readiness-1",
      gates: expect.any(Number)
    });
    expect(packet.releaseGate).toMatchObject({
      readinessId: "readiness-1",
      command: expect.stringContaining("--prototype-readiness .omega/no-ui-prototype-readiness.json")
    });
    expect(String(packet.releaseGate?.command)).toContain("--release-server http://release.local");
    expect(String((packet.readinessJson?.next as any).codeWorkerProofCommand)).toContain("--proof-source omega-cli:test-proof");
    expect(String((packet.readinessJson?.next as any).codeWorkerProofCommand)).toContain("--proof-tag prototype");
    expect(String((packet.readinessJson?.next as any).codeWorkerProofCommand)).toContain("--require-patch-integration");
  });

  it("preserves hosted proof replay context without secret literals", () => {
    const packet = codeWorkerPrototypeReadinessPacket({
      prototypeReadinessPath: "/workspace/.omega/no-ui-prototype-readiness.json",
      generatedAt: "2026-06-05T00:00:00.000Z",
      baseDir: "/workspace",
      sessionId: "hosted-session",
      transport: "server",
      codeWorkerProof: prototypeProofJson(),
      proofPassed: false,
      codeWorkerProofPath: "/workspace/.omega/code-worker-proof.json",
      proofReleaseEvidencePath: "/workspace/.omega/code-worker-proof-release-evidence.json",
      storePath: "/workspace/.omega/delegated-work.json",
      mailboxStorePath: "/workspace/.omega/agent-mailboxes.json",
      proofServerUrl: "http://omega.server",
      proofServerApiKeyEnv: "OMEGA_SERVER_TOKEN",
      proofRecordId: "proof-record",
      patchIntegration: {},
      requirements: requirementFlags({ requireNoUiPrototypeReady: true, requirePatchLifecycle: true })
    });

    const next = packet.readinessJson?.next as any;
    expect(String(next.codeWorkerProofCommand)).toContain("--server http://omega.server");
    expect(String(next.codeWorkerProofCommand)).toContain("--server-api-key-env OMEGA_SERVER_TOKEN");
    expect(String(next.codeWorkerProofCommand)).toContain("--proof-record-id proof-record-retry");
    expect(String(next.prototypeReadinessCommand)).toContain("--code-worker-server-api-key-env OMEGA_SERVER_TOKEN");
    expect(JSON.stringify(packet)).not.toContain("secret-value");
  });
});

function prototypeProofJson() {
  return omegaCodeWorkerPrototypeProofToJson(prototypeProof());
}

function prototypeProof() {
  return createOmegaCodeWorkerPrototypeProof({
    proofId: "proof-1",
    generatedAt: "2026-06-05T00:00:00.000Z",
    status: "passed",
    readinessStatus: "ready",
    baseDir: "/workspace",
    storePath: ".omega/delegated-work.json",
    mailboxStorePath: ".omega/agent-mailboxes.json",
    sessionId: "session-1",
    gates: { hasInteractiveSession: true },
    blockers: [],
    mailbox: { found: true },
    evidenceRefs: ["omega://evidence/proof"],
    artifactRefs: [],
    next: {}
  });
}

function requirementFlags(
  overrides: Partial<CodeWorkerPrototypeReadinessRequirementFlags> = {}
): CodeWorkerPrototypeReadinessRequirementFlags {
  return {
    requireNoUiPrototypeReady: false,
    requireReplSession: false,
    requirePatchIntegration: false,
    requirePatchLifecycle: false,
    requireBenchmarkReady: false,
    requireBenchmarkLeaderboardReady: false,
    requireRealtimeSpeech: false,
    requireSpeechProviderConformanceReady: false,
    requireAgentOrchestrationReady: false,
    requireDispatchRunEvalReady: false,
    requireWorkerSupervisorPoolEvalReady: false,
    requireWorkerRecoveryExecutionReady: false,
    ...overrides
  };
}

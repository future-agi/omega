import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type CodeWorkerPatchIntegrationProof } from "./code-worker-patch-integration-proof.js";
import { codeWorkerProofTailPacket } from "./code-worker-proof-tail.js";
import { type CodeWorkerPrototypeReadinessRequirementFlags } from "./code-worker-prototype-readiness-persistence.js";

describe("code-worker proof tail packet", () => {
  it("does not write readiness or learning packets when neither output is requested", async () => {
    const writes: Array<{ path: string; value: unknown }> = [];

    const packet = await codeWorkerProofTailPacket(baseInput({
      writeJsonFile: async (path, value) => {
        writes.push({ path, value });
      }
    }));

    expect(packet).toEqual({});
    expect(writes).toEqual([]);
  });

  it("writes prototype readiness with replay source, speech, and patch context", async () => {
    const writes: Array<{ path: string; value: unknown }> = [];
    const packet = await codeWorkerProofTailPacket(baseInput({
      args: [
        "--prototype-readiness-id",
        "readiness-1",
        "--proof-source",
        "omega-cli:test-proof",
        "--proof-tag",
        "prototype",
        "--speech-provider",
        "serve",
        "--speech-model",
        "speech-model"
      ],
      writeJsonFile: async (path, value) => {
        writes.push({ path, value });
      },
      prototypeReadinessPath: ".omega/no-ui-prototype-readiness.json",
      codeWorkerProofPath: ".omega/code-worker-proof.json",
      proofReleaseEvidencePath: ".omega/code-worker-proof-release-evidence.json",
      proofReleaseEvidencePacket: {
        releaseEvidence: { id: "release-evidence-1", passed: true },
        proofRecord: { id: "proof-record" }
      },
      proofRecordId: "proof-record",
      patchIntegration: patchIntegrationProof({ status: "passed", passed: true }),
      requirements: requirements({
        requirePatchIntegration: true,
        requireRealtimeSpeech: true,
        requireSpeechProviderConformanceReady: true
      })
    }));

    expect(packet.prototypeReadinessJson).toMatchObject({
      protocol: "omega-no-ui-prototype-readiness/v0",
      readinessId: "readiness-1",
      next: expect.objectContaining({
        codeWorkerProofCommand: expect.stringContaining("--proof-source omega-cli:test-proof"),
        speechProviderConformanceCommand: expect.stringContaining("--speech-provider serve")
      })
    });
    expect(String((packet.prototypeReadinessJson?.next as any).codeWorkerProofCommand)).toContain("--proof-tag prototype");
    expect(String((packet.prototypeReadinessJson?.next as any).codeWorkerProofCommand)).toContain("--speech-model speech-model");
    expect(String((packet.prototypeReadinessJson?.next as any).codeWorkerProofCommand)).toContain("--require-realtime-speech");
    expect(String((packet.prototypeReadinessJson?.next as any).codeWorkerProofCommand)).toContain("--require-speech-provider-conformance-ready");
    expect(writes).toEqual([
      {
        path: ".omega/no-ui-prototype-readiness.json",
        value: packet.prototypeReadinessJson
      }
    ]);
  });

  it("ignores proof-tail flags whose next token is another flag", async () => {
    const packet = await codeWorkerProofTailPacket(baseInput({
      args: [
        "--prototype-readiness-id",
        "--proof-source",
        "--proof-tag",
        "--speech-provider"
      ],
      prototypeReadinessPath: ".omega/no-ui-prototype-readiness.json",
      codeWorkerProofPath: ".omega/code-worker-proof.json",
      proofReleaseEvidencePath: ".omega/code-worker-proof-release-evidence.json"
    }));

    const next = packet.prototypeReadinessJson?.next as any;
    expect(packet.prototypeReadinessJson?.readinessId).not.toBe("--proof-source");
    expect(String(next.codeWorkerProofCommand)).not.toContain("--proof-source --proof-tag");
    expect(String(next.codeWorkerProofCommand)).not.toContain("--proof-tag --speech-provider");
    expect(String(next.codeWorkerProofCommand)).not.toContain("--speech-provider --");
  });

  it("feeds blocked prototype readiness into learning feedback capture", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "omega-proof-tail-learning-"));
    const learningOut = path.join(tmp, "learning-feedback.json");
    const artifactPlanOut = path.join(tmp, "artifact-plans.json");
    const packet = await codeWorkerProofTailPacket(baseInput({
      args: [
        "--capture-learning",
        "--learning-store",
        path.join(tmp, "learning-store.json"),
        "--learning-out",
        learningOut,
        "--learning-artifact-plan-out",
        artifactPlanOut
      ],
      baseDir: tmp,
      prototypeReadinessPath: path.join(tmp, "no-ui-prototype-readiness.json"),
      proofStatus: "blocked",
      readinessStatus: "needs_attention",
      blockers: ["Patch integration missing."],
      evidenceRefs: ["omega://evidence/session"],
      patchIntegration: patchIntegrationProof({
        status: "blocked",
        passed: false,
        blockers: ["Patch integration missing."]
      }),
      requirements: requirements({ requirePatchIntegration: true })
    }));

    expect(packet.prototypeReadinessJson).toMatchObject({
      ready: false,
      blockers: expect.any(Array)
    });
    expect(packet.learningFeedback).toMatchObject({
      protocol: "omega-code-worker-proof-learning-feedback/v0",
      status: "captured",
      summary: expect.objectContaining({
        experiences: 1,
        reviewRequired: true
      }),
      experiences: [
        expect.objectContaining({
          outcome: "failed",
          evidenceRefs: expect.arrayContaining(["omega://evidence/session"])
        })
      ]
    });
    expect(JSON.parse(await readFile(learningOut, "utf8"))).toMatchObject({ status: "captured" });
    expect(JSON.parse(await readFile(artifactPlanOut, "utf8"))).toMatchObject({
      artifactPlans: [expect.objectContaining({ risk: "high" })]
    });
  });
});

function baseInput(
  overrides: Partial<Parameters<typeof codeWorkerProofTailPacket>[0]> = {}
): Parameters<typeof codeWorkerProofTailPacket>[0] {
  return {
    args: [],
    writeJsonFile: async () => {},
    generatedAt: "2026-06-05T00:00:00.000Z",
    baseDir: "/workspace",
    sessionId: "session-1",
    transport: "file",
    proofJson: {
      protocol: "omega-code-worker-prototype-proof/v0",
      proofId: "proof-1",
      status: "passed",
      readinessStatus: "ready",
      evidenceRefs: ["omega://evidence/proof"]
    },
    proofStatus: "passed",
    readinessStatus: "ready",
    storePath: ".omega/delegated-work.json",
    mailboxStorePath: ".omega/agent-mailboxes.json",
    patchIntegration: patchIntegrationProof({ status: "not_required", passed: true }),
    requirements: requirements(),
    blockers: [],
    evidenceRefs: [],
    ...overrides
  };
}

function patchIntegrationProof(input: {
  readonly status: CodeWorkerPatchIntegrationProof["status"];
  readonly passed: boolean;
  readonly blockers?: readonly string[];
}): CodeWorkerPatchIntegrationProof {
  return {
    required: input.status !== "not_required",
    lifecycleRequired: false,
    status: input.status,
    passed: input.passed,
    patchCaptures: input.status === "passed" ? 1 : 0,
    capturedPatchRecordRefs: input.status === "passed" ? ["omega://delegated-work-artifact-records/patch-record"] : [],
    patchPolicyEvals: input.status === "passed" ? 1 : 0,
    patchPolicyRecordRefs: [],
    patchPolicyPassed: input.status === "passed",
    codeReviewReceipts: input.status === "passed" ? 1 : 0,
    codeReviewRecordRefs: [],
    reviewApproved: input.status === "passed",
    mergeReceipts: input.status === "passed" ? 1 : 0,
    mergeRecordRefs: [],
    mergeAcceptedPatch: input.status === "passed",
    restCycleConsolidations: input.status === "passed" ? 1 : 0,
    restCycleReady: input.status === "passed",
    patchReleaseGates: input.status === "passed" ? 1 : 0,
    patchReleaseGateConsolidated: input.status === "passed",
    restCycleRecordRefs: [],
    patchReleaseGateRecordRefs: [],
    evidenceRefs: [],
    blockers: input.blockers ?? []
  };
}

function requirements(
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

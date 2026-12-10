import { describe, expect, it } from "vitest";
import {
  createOmegaCodeWorkerPrototypeProof,
  createOmegaDelegatedWorkArtifactRecord,
  type OmegaNoUiPrototypeReadiness
} from "@omega/core";
import {
  codeWorkerProofExitCode,
  codeWorkerProofJsonResponse,
  codeWorkerProofTextResponse,
  type CodeWorkerProofResponseInput
} from "./code-worker-proof-response.js";

describe("code-worker proof response renderer", () => {
  it("builds JSON responses with optional release and readiness packets", () => {
    const record = proofRecord();
    const response = codeWorkerProofJsonResponse(baseInput({
      proofRecord: record,
      proofReleaseEvidence: {
        id: "evidence-1",
        kind: "delegated_work_artifact",
        status: "passed",
        passed: true,
        score: 1,
        summary: "ready",
        uri: "omega://release-evidence/evidence-1",
        metadata: {}
      } as any,
      proofReleaseGate: { command: "omega release create --delegated-work-record-id proof-record" },
      prototypeReadinessJson: { protocol: "omega-no-ui-prototype-readiness/v0", ready: true },
      prototypeReadinessSummary: { ready: true },
      prototypeReleaseGate: { command: "omega release create --prototype-readiness readiness.json" },
      learningFeedback: { status: "skipped" }
    }));

    expect(response).toMatchObject({
      out: ".omega/code-worker-proof.json",
      proofReleaseEvidenceOut: ".omega/proof-release-evidence.json",
      prototypeReadinessOut: ".omega/no-ui-prototype-readiness.json",
      proof: { proofId: "proof-1" },
      proofRecord: { id: "proof-record" },
      proofReleaseGate: { command: expect.stringContaining("omega release create") },
      prototypeReadiness: { ready: true },
      prototypeReadinessSummary: { ready: true },
      prototypeReleaseGate: { command: expect.stringContaining("--prototype-readiness") },
      learningFeedback: { status: "skipped" }
    });
  });

  it("builds plain text proof summaries with blockers and handoff paths", () => {
    const text = codeWorkerProofTextResponse(baseInput({
      latestRecord: { id: "session-record" } as any,
      latestSession: { status: "succeeded", turns: [{}, {}] } as any,
      latestEvalRecord: { id: "eval-record" } as any,
      latestEval: { status: "passed", score: 0.875 } as any,
      mailbox: { summary: { deliveryCount: 4, pendingCount: 1 } } as any,
      blockers: ["Patch integration missing."],
      proofRecord: proofRecord(),
      proofReleaseGate: { command: "omega release create --delegated-work-record-id proof-record" },
      prototypeReleaseGate: { command: "omega release create --prototype-readiness readiness.json" },
      learningFeedback: {
        learningOut: ".omega/learning.json",
        artifactPlanOut: ".omega/learning-artifacts.json"
      }
    }));

    expect(text).toContain("Code-worker proof: passed");
    expect(text).toContain("Latest session: session-record succeeded turns=2");
    expect(text).toContain("Latest eval: eval-record passed score=0.875");
    expect(text).toContain("Mailbox: 4 deliveries, 1 pending");
    expect(text).toContain("- Patch integration missing.");
    expect(text).toContain("Proof record: proof-record");
    expect(text).toContain("Learning feedback: .omega/learning.json");
    expect(text).toContain("Next: omega code-worker continue --task \"...\" --sandbox-root /workspace");
  });

  it("returns nonzero only when check mode sees failed proof or readiness", () => {
    expect(codeWorkerProofExitCode(baseInput({ check: false, proofStatus: "blocked" }))).toBe(0);
    expect(codeWorkerProofExitCode(baseInput({ check: true, proofStatus: "blocked" }))).toBe(1);
    expect(codeWorkerProofExitCode(baseInput({
      check: true,
      proofStatus: "passed",
      prototypeReadiness: { ready: false } as OmegaNoUiPrototypeReadiness
    }))).toBe(1);
    expect(codeWorkerProofExitCode(baseInput({
      check: true,
      proofStatus: "passed",
      prototypeReadiness: { ready: true } as OmegaNoUiPrototypeReadiness
    }))).toBe(0);
  });
});

function baseInput(overrides: Partial<CodeWorkerProofResponseInput> = {}): CodeWorkerProofResponseInput {
  return {
    proofStatus: "passed",
    readinessStatus: "ready",
    baseDir: "/workspace",
    sessionId: "session-1",
    proofOut: ".omega/code-worker-proof.json",
    proofReleaseEvidenceOut: ".omega/proof-release-evidence.json",
    prototypeReadinessOut: ".omega/no-ui-prototype-readiness.json",
    proofJson: { proofId: "proof-1" },
    blockers: [],
    check: false,
    ...overrides
  };
}

function proofRecord() {
  return createOmegaDelegatedWorkArtifactRecord({
    id: "proof-record",
    artifact: createOmegaCodeWorkerPrototypeProof({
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
      evidenceRefs: [],
      artifactRefs: [],
      next: {}
    })
  });
}

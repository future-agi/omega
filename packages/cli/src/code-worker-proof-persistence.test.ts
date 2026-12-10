import { describe, expect, it } from "vitest";
import {
  createOmegaCodeWorkerPrototypeProof,
  createOmegaDelegatedWorkArtifactRecord
} from "@omega/core";
import {
  codeWorkerProofRecordInput,
  codeWorkerProofReleaseEvidence,
  codeWorkerProofReleaseEvidencePacket,
  codeWorkerProofReleaseGatePacket,
  saveCodeWorkerProofPersistencePacket,
  type CodeWorkerProofRequirementFlags
} from "./code-worker-proof-persistence.js";

describe("code-worker proof persistence helpers", () => {
  it("builds local proof record inputs with deduped tags and requirement metadata", () => {
    const proof = prototypeProof("passed");
    const input = codeWorkerProofRecordInput({
      proof,
      proofRecordId: "proof-record",
      proofSource: "omega-cli:test",
      proofTags: ["custom", "custom", "code-worker"],
      sessionId: "session-1",
      transport: "file",
      requirements: requirementFlags({ requirePatchIntegration: true })
    });

    expect(input).toMatchObject({
      id: "proof-record",
      artifact: proof,
      source: "omega-cli:test",
      tags: ["code-worker-proof", "code-worker", "prototype-proof", "session-1", "custom"],
      metadata: expect.objectContaining({
        source: "omega-cli",
        surface: "code-worker-proof",
        sessionId: "session-1",
        transport: "file",
        requirePatchIntegration: true,
        requireBenchmarkReady: false
      })
    });
  });

  it("builds hosted proof record inputs with server metadata", () => {
    const input = codeWorkerProofRecordInput({
      proof: prototypeProof("passed"),
      sessionId: "hosted-session",
      transport: "server",
      serverUrl: "http://omega.local",
      requirements: requirementFlags({ requireNoUiPrototypeReady: true })
    });

    expect(input.source).toBe("omega-cli:code-worker-proof");
    expect(input.metadata).toMatchObject({
      transport: "server",
      serverUrl: "http://omega.local",
      requireNoUiPrototypeReady: true
    });
  });

  it("builds release evidence packets and local release-gate commands", () => {
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: "proof-record",
      artifact: prototypeProof("passed"),
      source: "omega-cli:test",
      tags: ["code-worker-proof"]
    });
    const releaseEvidence = codeWorkerProofReleaseEvidence(record);
    const gate = codeWorkerProofReleaseGatePacket({
      proofRecord: record,
      proofReleaseEvidence: releaseEvidence,
      storePath: ".omega/delegated-work.json",
      releaseEvidencePath: ".omega/proof-release-evidence.json"
    });
    const packet = codeWorkerProofReleaseEvidencePacket({
      proofRecord: record,
      proofReleaseEvidence: releaseEvidence,
      proofReleaseGate: gate
    });

    expect(releaseEvidence).toMatchObject({
      id: "delegated_work_artifact_proof-record",
      passed: true,
      uri: "omega://delegated-work-artifact-records/proof-record"
    });
    expect(gate).toMatchObject({
      recordId: "proof-record",
      evidenceId: releaseEvidence.id,
      passed: true,
      storePath: ".omega/delegated-work.json"
    });
    expect(String(gate.command)).toContain("--delegated-work-release-evidence .omega/proof-release-evidence.json");
    expect(packet).toMatchObject({
      releaseEvidence: expect.objectContaining({ id: releaseEvidence.id }),
      proofRecord: expect.objectContaining({ id: "proof-record" }),
      proofReleaseGate: expect.objectContaining({ recordId: "proof-record" })
    });
  });

  it("builds hosted release-gate commands with delegated-work and release servers", () => {
    const record = createOmegaDelegatedWorkArtifactRecord({
      id: "hosted-proof-record",
      artifact: prototypeProof("passed")
    });
    const gate = codeWorkerProofReleaseGatePacket({
      proofRecord: record,
      proofReleaseEvidence: codeWorkerProofReleaseEvidence(record),
      storePath: "ignored.json",
      serverUrl: "http://omega.server",
      releaseServerUrl: "http://omega.release",
      releaseServerApiKeyEnv: "OMEGA_RELEASE_TOKEN"
    });

    expect(gate).toMatchObject({
      recordId: "hosted-proof-record",
      serverUrl: "http://omega.server"
    });
    expect(String(gate.command)).toContain("--release-server http://omega.release");
    expect(String(gate.command)).toContain("--release-server-api-key-env OMEGA_RELEASE_TOKEN");
    expect(String(gate.command)).toContain("--delegated-work-record-id hosted-proof-record");
    expect(String(gate.command)).toContain("--delegated-work-server http://omega.server");
  });

  it("skips record and release writes when proof saving is not requested", async () => {
    const packet = await saveCodeWorkerProofPersistencePacket({
      saveProofRecord: false,
      saveRecord: async () => {
        throw new Error("saveRecord should not be called");
      },
      writeJsonFile: async () => {
        throw new Error("writeJsonFile should not be called");
      },
      proof: prototypeProof("passed"),
      sessionId: "session-1",
      transport: "file",
      requirements: requirementFlags(),
      storePath: ".omega/delegated-work.json",
      proofReleaseEvidenceOut: ".omega/proof-release-evidence.json"
    });

    expect(packet).toEqual({});
  });

  it("saves proof records, release evidence, and release evidence files as one packet", async () => {
    const writes: Array<{ path: string; value: unknown }> = [];
    let savedInput: unknown;
    const packet = await saveCodeWorkerProofPersistencePacket({
      saveProofRecord: true,
      saveRecord: async (input) => {
        savedInput = input;
        return createOmegaDelegatedWorkArtifactRecord({
          id: input.id ?? "saved-proof-record",
          artifact: input.artifact,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
        });
      },
      writeJsonFile: async (path, value) => {
        writes.push({ path, value });
      },
      proof: prototypeProof("passed"),
      proofRecordId: "proof-record",
      proofSource: "omega-cli:test",
      proofTags: ["custom"],
      sessionId: "session-1",
      transport: "server",
      serverUrl: "http://omega.server",
      requirements: requirementFlags({ requirePatchIntegration: true }),
      storePath: ".omega/delegated-work.json",
      proofReleaseEvidenceOut: ".omega/proof-release-evidence.json",
      releaseEvidencePathForGate: ".omega/proof-release-evidence.json",
      releaseServerUrl: "http://omega.release",
      releaseServerApiKeyEnv: "OMEGA_RELEASE_TOKEN"
    });

    expect(savedInput).toMatchObject({
      id: "proof-record",
      source: "omega-cli:test",
      tags: expect.arrayContaining(["code-worker-proof", "session-1", "custom"]),
      metadata: expect.objectContaining({
        transport: "server",
        serverUrl: "http://omega.server",
        requirePatchIntegration: true
      })
    });
    expect(packet.proofRecord).toMatchObject({ id: "proof-record" });
    expect(packet.proofReleaseEvidence).toMatchObject({
      id: "delegated_work_artifact_proof-record",
      passed: true
    });
    expect(packet.proofReleaseEvidencePacket).toMatchObject({
      releaseEvidence: expect.objectContaining({ id: "delegated_work_artifact_proof-record" }),
      proofRecord: expect.objectContaining({ id: "proof-record" })
    });
    expect(packet.proofReleaseGate).toMatchObject({
      recordId: "proof-record",
      serverUrl: "http://omega.server"
    });
    expect(String(packet.proofReleaseGate?.command)).toContain("--delegated-work-release-evidence .omega/proof-release-evidence.json");
    expect(String(packet.proofReleaseGate?.command)).toContain("--release-server http://omega.release");
    expect(writes).toEqual([
      {
        path: ".omega/proof-release-evidence.json",
        value: expect.objectContaining({
          releaseEvidence: expect.objectContaining({ id: "delegated_work_artifact_proof-record" }),
          proofRecord: expect.objectContaining({ id: "proof-record" }),
          proofReleaseGate: expect.objectContaining({ recordId: "proof-record" })
        })
      }
    ]);
  });

  it("writes auto release evidence without binding the auto path into the release gate command", async () => {
    const writes: Array<{ path: string; value: unknown }> = [];
    const packet = await saveCodeWorkerProofPersistencePacket({
      saveProofRecord: true,
      saveRecord: async (input) => createOmegaDelegatedWorkArtifactRecord({
        id: input.id ?? "auto-proof-record",
        artifact: input.artifact
      }),
      writeJsonFile: async (path, value) => {
        writes.push({ path, value });
      },
      proof: prototypeProof("passed"),
      sessionId: "session-1",
      transport: "file",
      requirements: requirementFlags(),
      storePath: ".omega/delegated-work.json",
      proofReleaseEvidenceOut: ".omega/code-worker-proof-release-evidence.json"
    });

    expect(writes).toEqual([
      {
        path: ".omega/code-worker-proof-release-evidence.json",
        value: expect.objectContaining({
          releaseEvidence: expect.objectContaining({ id: "delegated_work_artifact_auto-proof-record" }),
          proofReleaseGate: expect.objectContaining({ recordId: "auto-proof-record" })
        })
      }
    ]);
    expect(String(packet.proofReleaseGate?.command)).not.toContain("--delegated-work-release-evidence");
    expect(String(packet.proofReleaseGate?.command)).not.toContain(".omega/code-worker-proof-release-evidence.json");
  });
});

function prototypeProof(status: "passed" | "blocked") {
  return createOmegaCodeWorkerPrototypeProof({
    proofId: `proof-${status}`,
    generatedAt: "2026-06-05T00:00:00.000Z",
    status,
    readinessStatus: status === "passed" ? "ready" : "needs_attention",
    baseDir: "/workspace",
    storePath: ".omega/delegated-work.json",
    mailboxStorePath: ".omega/agent-mailboxes.json",
    sessionId: "session-1",
    gates: { hasInteractiveSession: status === "passed" },
    blockers: status === "passed" ? [] : ["Blocked."],
    mailbox: { found: true },
    evidenceRefs: ["omega://evidence/proof"],
    artifactRefs: [],
    next: {}
  });
}

function requirementFlags(overrides: Partial<CodeWorkerProofRequirementFlags> = {}): CodeWorkerProofRequirementFlags {
  return {
    requireNoUiPrototypeReady: false,
    requireReplSession: false,
    requirePatchIntegration: false,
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

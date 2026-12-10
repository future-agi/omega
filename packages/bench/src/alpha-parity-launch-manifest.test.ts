import { describe, expect, it } from "vitest";
import {
  assembleTerminalBenchAlphaParityLaunchManifest,
  sha256TerminalBenchAlphaParityArchive,
  type TerminalBenchAlphaParityReceiptArchive,
} from "./alpha-parity-launch-manifest.js";

const compositionReference = {
  protocol: "omega-alpha-runtime-composition-reference/v1" as const,
  profileId: "alpha-parity-v1" as const,
  compositionFingerprint: "b".repeat(64),
  executedVerification: {
    isolationUnavailable: "block" as const,
    verifierImplementationId: "omega-core-docker-workspace-snapshot/v1",
  },
};
const releaseTask = {
  taskId: "terminal-bench-task-1",
  taskBindingSha256: "f".repeat(64),
};

function receiptArchive(options: {
  runId?: string;
  releaseAttemptId?: string;
  taskId?: string;
  taskBindingSha256?: string;
} = {}): TerminalBenchAlphaParityReceiptArchive {
  const taskId = options.taskId ?? releaseTask.taskId;
  const requirementEvidence = [{ requirement: "task contract", status: "verified" as const, checkId: "check-1" }];
  const body = {
    protocol: "omega-alpha-parity-receipt/v4" as const,
    release: {
      protocol: "omega-alpha-parity-release-attempt/v1" as const,
      target: "terminal-bench-v2" as const,
      attemptId: options.releaseAttemptId ?? "release-attempt-1",
      taskId,
      taskBindingSha256: options.taskBindingSha256 ?? releaseTask.taskBindingSha256,
    },
    composition: compositionReference,
    run: {
      runId: options.runId ?? "worker-run-1",
      taskId,
      taskAttemptId: "task-attempt-1",
      startedAtMs: 10,
      endedAtMs: 40,
      outcome: "completed" as const,
    },
    verifier: {
      attemptId: "verifier-attempt-1",
      isolation: {
        implementationId: "omega-core-docker-workspace-snapshot/v1",
        imageId: `sha256:${"c".repeat(64)}`,
        containerId: "d".repeat(64),
        attemptNonce: "verifier-attempt-1",
        containerNonce: "container-nonce-1",
        labels: {
          "com.futureagi.omega.executed-verifier": "true",
          "com.futureagi.omega.executed-verifier-attempt": "verifier-attempt-1",
          "com.futureagi.omega.executed-verifier-container": "container-nonce-1",
        },
        workspaceBindHash: "e".repeat(64),
      },
      startedAtMs: 20,
      endedAtMs: 35,
      outcome: "verified" as const,
      result: {
        status: "verified" as const,
        requirementEvidence,
        requirementEvidenceHash: sha256TerminalBenchAlphaParityArchive(requirementEvidence),
      },
      operations: { count: 2, commandCount: 1, failedCount: 0 },
      cleanup: { identity: "d".repeat(64), completedAtMs: 34, outcome: "completed" as const },
    },
  };
  return { ...body, receiptFingerprint: sha256TerminalBenchAlphaParityArchive(body) };
}

function assemble(receiptArchive: TerminalBenchAlphaParityReceiptArchive, codeWorkerRunId = "worker-run-1") {
  return assembleTerminalBenchAlphaParityLaunchManifest({
    receiptArchive,
    compositionReference,
    codeWorkerRunId,
    releaseTask,
    officialRun: true,
    codeWorkerAttempts: 1,
  });
}

describe("Terminal-Bench alpha launch result assembly", () => {
  it("assembles an archive that is fully validated and bound to the child result", () => {
    const archive = receiptArchive();
    const result = assemble(archive);

    expect(result).toMatchObject({
      protocol: "omega-terminal-bench-alpha-launch-manifest/v2",
      receipt_fingerprint: archive.receiptFingerprint,
      receipt_archive_sha256: sha256TerminalBenchAlphaParityArchive(archive),
      release_target: "terminal-bench-v2",
      release_attempt_id: "release-attempt-1",
      release_task_id: releaseTask.taskId,
      release_task_binding_sha256: releaseTask.taskBindingSha256,
      code_worker_run_id: "worker-run-1",
      task_attempt_id: "task-attempt-1",
      composition_fingerprint: "b".repeat(64),
      code_worker_attempts: 1,
      runtime: { official_run: true, alpha_parity: true, code_worker_alpha_parity: true },
    });
  });

  it("rejects an archive mutation even when its outer digest-shaped fields remain present", () => {
    const archive = receiptArchive();
    const mutated = {
      ...archive,
      verifier: { ...archive.verifier, operations: { ...archive.verifier.operations, failedCount: 1 } },
    };
    expect(() => assemble(mutated)).toThrow(/fingerprint does not match/i);
  });

  it("rejects a valid archive replayed from another code-worker attempt", () => {
    expect(() => assemble(receiptArchive({ runId: "worker-run-other", releaseAttemptId: "release-attempt-other" })))
      .toThrow(/does not belong to the code-worker result/i);
  });

  it("rejects a valid archive replayed from another bound benchmark task", () => {
    expect(() => assemble(receiptArchive({
      taskId: "terminal-bench-task-2",
      taskBindingSha256: "a".repeat(64),
    }))).toThrow(/release attempt is invalid/i);
  });

  it("rejects a nonstandard runtime or additional worker attempt", () => {
    const archive = receiptArchive();
    expect(() => assembleTerminalBenchAlphaParityLaunchManifest({
      receiptArchive: archive,
      compositionReference,
      codeWorkerRunId: "worker-run-1",
      releaseTask,
      officialRun: false,
      codeWorkerAttempts: 1,
    })).toThrow(/completed runtime-issued alpha receipt archive/i);
    expect(() => assembleTerminalBenchAlphaParityLaunchManifest({
      receiptArchive: archive,
      compositionReference,
      codeWorkerRunId: "worker-run-1",
      releaseTask,
      officialRun: true,
      codeWorkerAttempts: 2,
    })).toThrow(/completed runtime-issued alpha receipt archive/i);
  });
});

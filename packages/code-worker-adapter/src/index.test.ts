import { describe, expect, it } from "vitest";
import {
  OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL,
  OMEGA_CODE_WORKER_ADAPTER_REQUIRED_EVIDENCE,
  OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL,
  OMEGA_TERMINAL_WORKER_PROFILE_REQUIRED_EVIDENCE,
  createOmegaCodeWorkerAdapterKitResult,
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerAdapterSubagentProfile,
  createOmegaTerminalWorkerProfile,
  isOmegaCodeWorkerAdapterKitResult,
  isOmegaTerminalWorkerProfile,
  omegaCodeWorkerAdapterKitResultToJson,
  omegaTerminalWorkerProfileToJson,
  summarizeOmegaTerminalWorkerProfile,
  summarizeOmegaCodeWorkerAdapterKitResult
} from "./index.js";

describe("code worker adapter kit", () => {
  it("creates neutral code-worker manifests with supervisor-pool eval evidence requirements", () => {
    const manifest = createOmegaCodeWorkerAdapterManifest({
      adapterId: "code-worker:local-patch",
      createdAt: "2026-06-01T13:00:00.000Z",
      name: "Local Patch Worker",
      command: "worker-cli",
      args: ["exec"],
      taskDelivery: "args",
      taskArgFlag: "--task",
      roles: ["implementer", "reviewer"],
      capabilityRefs: ["code_edit", "code_review", "test_execution"]
    });

    expect(manifest).toMatchObject({
      protocol: "omega-delegated-worker-adapter-manifest/v0",
      adapterId: "code-worker:local-patch",
      runtimeKind: "code_worker",
      mode: "single_command",
      taskDelivery: "args",
      evidenceContract: expect.objectContaining({
        transcriptPolicy: "redacted_replay_ref",
        releaseGate: "delegated_work_ready",
        expectedEvidence: expect.arrayContaining([...OMEGA_CODE_WORKER_ADAPTER_REQUIRED_EVIDENCE])
      }),
      metadata: expect.objectContaining({
        adapterKit: "@omega/code-worker-adapter",
        adapterKitProtocol: OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL
      })
    });

    const profile = createOmegaCodeWorkerAdapterSubagentProfile(manifest, {
      task: "Patch the worker lane.",
      args: ["--json"],
      cwd: "."
    });

    expect(profile).toMatchObject({
      id: "profile_code-worker_local-patch",
      name: "Local Patch Worker",
      command: "worker-cli",
      args: ["exec", "--task", "Patch the worker lane.", "--json"],
      cwd: ".",
      metadata: expect.objectContaining({
        protocol: "omega-delegated-worker-adapter-manifest/v0",
        adapterId: "code-worker:local-patch",
        runtimeKind: "code_worker",
        taskDelivery: "args"
      })
    });
  });

  it("passes admission only when execution, pool, and pool eval evidence are attached", () => {
    const manifest = createOmegaCodeWorkerAdapterManifest({
      adapterId: "code-worker:admitted",
      createdAt: "2026-06-01T13:01:00.000Z",
      name: "Admitted Code Worker",
      command: "worker-cli"
    });
    const result = createOmegaCodeWorkerAdapterKitResult({
      kitId: "code-worker-adapter-kit-admitted",
      generatedAt: "2026-06-01T13:02:00.000Z",
      manifest,
      evidence: {
        adapterRecordId: "adapter-record-admitted",
        delegatedWorkRecordIds: ["delegated-work-record-admitted"],
        workerPoolRecordId: "worker-pool-record-admitted",
        workerPoolStatus: "ready",
        workerPoolEvalRecordId: "worker-pool-eval-record-admitted",
        workerPoolEvalStatus: "passed",
        proofRefs: ["proof:code-worker-adapter-kit"]
      },
      redactionSecrets: ["secret-never-stored"],
      metadata: { source: "unit-test" }
    });

    expect(isOmegaCodeWorkerAdapterKitResult(result)).toBe(true);
    expect(result).toMatchObject({
      protocol: OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL,
      kitId: "code-worker-adapter-kit-admitted",
      adapterId: "code-worker:admitted",
      status: "passed",
      ready: true,
      summary: expect.objectContaining({
        failedGates: 0,
        warningGates: 0,
        workerPoolRecordReady: true,
        workerPoolEvalReady: true
      }),
      evidence: expect.objectContaining({
        adapterRecordRef: "omega://delegated-worker-adapter-records/adapter-record-admitted",
        delegatedWorkRecordRefs: ["omega://delegated-work-artifact-records/delegated-work-record-admitted"],
        workerPoolRecordRef: "omega://delegated-work-artifact-records/worker-pool-record-admitted",
        workerPoolEvalRecordRef: "omega://delegated-work-artifact-records/worker-pool-eval-record-admitted"
      })
    });
    expect(summarizeOmegaCodeWorkerAdapterKitResult(result)).toMatchObject({
      status: "passed",
      ready: true,
      adapterId: "code-worker:admitted",
      failedGates: 0,
      workerPoolEvalReady: true
    });
    expect(JSON.stringify(omegaCodeWorkerAdapterKitResultToJson(result))).not.toContain("secret-never-stored");
  });

  it("fails when a candidate has not produced a worker-pool eval", () => {
    const result = createOmegaCodeWorkerAdapterKitResult({
      generatedAt: "2026-06-01T13:03:00.000Z",
      manifestInput: {
        adapterId: "code-worker:missing-eval",
        command: "worker-cli"
      },
      evidence: {
        delegatedWorkRecordIds: ["delegated-work-record-missing-eval"],
        workerPoolRecordId: "worker-pool-record-missing-eval"
      }
    });

    expect(result.status).toBe("failed");
    expect(result.ready).toBe(false);
    expect(result.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "worker_pool_eval",
        status: "failed"
      })
    ]));
  });

  it("fails when the worker-pool eval did not pass", () => {
    const result = createOmegaCodeWorkerAdapterKitResult({
      generatedAt: "2026-06-01T13:06:00.000Z",
      manifestInput: {
        adapterId: "code-worker:failed-eval",
        command: "worker-cli"
      },
      evidence: {
        delegatedWorkRecordIds: ["delegated-work-record-failed-eval"],
        workerPoolRecordId: "worker-pool-record-failed-eval",
        workerPoolStatus: "ready",
        workerPoolEvalRecordId: "worker-pool-eval-record-failed-eval",
        workerPoolEvalStatus: "failed"
      }
    });

    expect(result.status).toBe("failed");
    expect(result.ready).toBe(false);
    expect(result.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "worker_pool_eval",
        status: "failed",
        metadata: { workerPoolEvalStatus: "failed" }
      })
    ]));
  });

  it("compiles a terminal worker profile into runtime and adapter contracts", () => {
    const profile = createOmegaTerminalWorkerProfile({
      profileId: "terminal-worker-profile:prototype",
      generatedAt: "2026-06-03T08:00:00.000Z",
      name: "Prototype Terminal Worker",
      runtimeId: "worker-runtime:prototype-terminal",
      adapterId: "worker-adapter:prototype-terminal",
      command: "omega-terminal-worker",
      args: ["chat"],
      taskDelivery: "args",
      taskArgFlag: "--task",
      roles: ["implementer", "reviewer"],
      capabilityRefs: ["code_edit", "code_review", "test_execution", "shell"],
      eventPrefixes: ["OMEGA_TURN"],
      patchMaxFiles: 100,
      transcriptKeepRecent: 6,
      negotiationMaxRounds: 2,
      releaseGates: ["worker_runtime_admission_ready", "patch_capture_reviewed"]
    });

    expect(isOmegaTerminalWorkerProfile(profile)).toBe(true);
    expect(profile).toMatchObject({
      protocol: OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL,
      profileId: "terminal-worker-profile:prototype",
      runtimeContract: expect.objectContaining({
        protocol: "omega-worker-runtime-contract/v0",
        runtimeId: "worker-runtime:prototype-terminal",
        mode: "interactive_terminal",
        command: "omega-terminal-worker",
        args: ["chat"],
        taskDelivery: "args",
        taskArgFlag: "--task",
        eventPrefixes: ["OMEGA_TURN"],
        supportsStreaming: true,
        supportsControlFile: true,
        supportsResume: true
      }),
      adapterManifest: expect.objectContaining({
        protocol: "omega-delegated-worker-adapter-manifest/v0",
        adapterId: "worker-adapter:prototype-terminal",
        runtimeKind: "terminal_worker",
        mode: "interactive_terminal",
        evidenceContract: expect.objectContaining({
          expectedEvidence: expect.arrayContaining([
            ...OMEGA_TERMINAL_WORKER_PROFILE_REQUIRED_EVIDENCE,
            "omega-worker-patch-capture/v0",
            "omega-worker-command-approval/v0",
            "omega-interactive-worker-transcript-compaction/v0",
            "omega-main-worker-negotiation/v0"
          ])
        })
      }),
      patchPolicy: expect.objectContaining({
        required: true,
        method: "git-working-tree",
        maxFiles: 100
      }),
      transcriptPolicy: expect.objectContaining({
        required: true,
        keepRecent: 6
      }),
      negotiationPolicy: expect.objectContaining({
        required: true,
        mailboxRequired: true,
        commitmentRequired: true,
        maxRounds: 2
      }),
      releaseGates: ["worker_runtime_admission_ready", "patch_capture_reviewed"]
    });
    expect(summarizeOmegaTerminalWorkerProfile(profile)).toMatchObject({
      protocol: OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL,
      runtimeId: "worker-runtime:prototype-terminal",
      adapterId: "worker-adapter:prototype-terminal",
      patchCaptureRequired: true,
      transcriptCompactionRequired: true,
      negotiationRequired: true
    });
    expect(omegaTerminalWorkerProfileToJson(profile)).toMatchObject({
      runtimeContract: { runtimeId: "worker-runtime:prototype-terminal" },
      adapterManifest: { adapterId: "worker-adapter:prototype-terminal" }
    });
  });

  it("omits disabled terminal worker policy evidence from required evidence", () => {
    const profile = createOmegaTerminalWorkerProfile({
      command: "omega-terminal-worker",
      commandApprovalRequired: false,
      patchRequired: false,
      transcriptRequired: false,
      negotiationRequired: false
    });

    expect(profile.requiredEvidence).not.toEqual(expect.arrayContaining([
      "omega-worker-command-approval/v0",
      "omega-worker-patch-capture/v0",
      "omega-interactive-worker-transcript-compaction/v0",
      "omega-main-worker-negotiation/v0"
    ]));
    expect(profile.adapterManifest.evidenceContract.expectedEvidence).not.toEqual(expect.arrayContaining([
      "omega-worker-command-approval/v0",
      "omega-worker-patch-capture/v0",
      "omega-interactive-worker-transcript-compaction/v0",
      "omega-main-worker-negotiation/v0"
    ]));
    expect(summarizeOmegaTerminalWorkerProfile(profile)).toMatchObject({
      commandApprovalRequired: false,
      patchCaptureRequired: false,
      transcriptCompactionRequired: false,
      negotiationRequired: false
    });
  });
});

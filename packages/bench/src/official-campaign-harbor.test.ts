import { createHash } from "node:crypto";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTerminalBenchOfficialRunManifest } from "./official-adapter.js";
import {
  createTerminalBenchOfficialCampaignPlan,
  expandTerminalBenchOfficialCampaignTrial
} from "./official-campaign-plan.js";
import { executeTerminalBenchOfficialCampaignHarborTrial } from "./official-campaign-harbor.js";
import { importTerminalBenchOfficialRunEvidence } from "./official-results.js";
import {
  createTerminalBenchReleaseTaskBinding,
  OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV,
  OMEGA_TERMINAL_BENCH_RELEASE_TASK_ID_ENV
} from "./terminal-bench-release-task-binding.js";
import {
  OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_ENV,
  OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_SHA256_ENV
} from "./official-harbor-runtime-capability.js";
import {
  sha256TerminalBenchAlphaParityArchive
} from "./alpha-parity-receipt-archive.js";
import {
  createTerminalBenchHostAuthenticatedHandoffIssuance,
  TERMINAL_BENCH_HOST_HANDOFF_SIDECAR_NAME
} from "./host-authenticated-official-grader-handoff.js";

const PARITY_FINGERPRINT = "a".repeat(64);
const FAKE_DOCKER_CONTENT = "#!/bin/sh\nexit 0\n";

describe("official campaign Harbor executor", () => {
  it("injects the exact parent-owned release environment into a fresh local alpha-parity launch", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-task-binding-"));
    try {
      const datasetPath = path.join(root, "dataset");
      await writeLocalTaskFixture(datasetPath, "task-a");
      const dockerExecutable = await writeFakeDockerExecutable(root);
      const jobs = path.join(root, "jobs");
      const manifest = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: process.execPath,
        agent: "omega",
        model: "openai/test",
        dataset: "terminal-bench@2.1",
        datasetPath,
        outputPath: jobs,
        taskIds: ["task-a"],
        agentKwargs: ["omega_agent_parity=1"]
      });
      const plan = createTerminalBenchOfficialCampaignPlan({
        campaignId: "parent-task-binding",
        manifest,
        totalTrials: 1,
        concurrency: 1,
        expectedAgentParityFingerprint: PARITY_FINGERPRINT
      });
      const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);
      const expected = await createTerminalBenchReleaseTaskBinding({
        datasetPath,
        datasetVersion: "2.1",
        taskId: trial.taskId
      });
      let launchedEnvironment: NodeJS.ProcessEnv | undefined;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: {
          PATH: path.dirname(dockerExecutable)
        },
        runCommand: async (input) => {
          launchedEnvironment = input.environment;
          throw new Error("binding-observed");
        }
      })).rejects.toThrow("binding-observed");

      expect(launchedEnvironment).toMatchObject({
        TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
        OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
        OMEGA_TB_MAX_TURNS: "unbounded",
        OMEGA_TB_TOOL_TIMEOUT_MS: "0",
        [OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_ENV]: dockerExecutable,
        [OMEGA_TERMINAL_BENCH_HARBOR_DOCKER_BIN_SHA256_ENV]: createHash("sha256")
          .update(FAKE_DOCKER_CONTENT)
          .digest("hex"),
        [OMEGA_TERMINAL_BENCH_RELEASE_TASK_ID_ENV]: "task-a",
        [OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV]: expected.taskBindingSha256
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a conflicting caller-owned release environment value", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-env-conflict-"));
    try {
      const datasetPath = path.join(root, "dataset");
      await writeLocalTaskFixture(datasetPath, "task-a");
      const dockerExecutable = await writeFakeDockerExecutable(root);
      const trial = createLocalAlphaParityTrial({
        campaignId: "caller-env-conflict",
        datasetPath,
        outputPath: path.join(root, "jobs")
      });
      let launches = 0;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: {
          PATH: path.dirname(dockerExecutable),
          TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "0"
        },
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      })).rejects.toThrow(
        /conflicts with the parent-owned release environment: TUI_SIM_TERMINAL_BENCH_RELEASE_GATE/
      );

      expect(launches).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a conflicting manifest runner environment value", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-runner-env-conflict-"));
    try {
      const datasetPath = path.join(root, "dataset");
      await writeLocalTaskFixture(datasetPath, "task-a");
      const dockerExecutable = await writeFakeDockerExecutable(root);
      const trial = createLocalAlphaParityTrial({
        campaignId: "runner-env-conflict",
        datasetPath,
        outputPath: path.join(root, "jobs"),
        runnerEnv: ["TUI_SIM_TERMINAL_BENCH_RELEASE_GATE=0"]
      });
      let launches = 0;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: {
          PATH: path.dirname(dockerExecutable)
        },
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      })).rejects.toThrow(
        /conflicts with the parent-owned release environment: TUI_SIM_TERMINAL_BENCH_RELEASE_GATE/
      );

      expect(launches).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finalizes a trusted official-grader pass before importing a recovered job", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-grader-pass-"));
    try {
      const { trial, dockerExecutable } = await localAlphaParityCampaignTrial(root, "grader-pass");
      const fixture = await writeOfficialGraderHandoffJob(trial, {
        isResolved: true,
        reward: 1
      });
      let launches = 0;
      let observedEnvelope: unknown;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: { PATH: path.dirname(dockerExecutable) },
        runCommand: async () => {
          launches += 1;
          return 0;
        },
        importEvidence: async () => {
          const result = await readJsonRecord(fixture.trialResultPath);
          observedEnvelope = (
            (result.verifier_result as Record<string, unknown>).metadata as Record<string, unknown>
          ).omega_alpha_parity_official_grader;
          throw new Error("grader-pass-import-observed");
        }
      })).rejects.toThrow("grader-pass-import-observed");

      expect(launches).toBe(0);
      expect(observedEnvelope).toEqual(fixture.expectedEnvelope);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finalizes a Harbor 0.15 reward-only pass with its path task identity", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-grader-v015-"));
    try {
      const datasetPath = path.join(root, "dataset");
      await writeLocalTaskFixture(datasetPath, "task-a");
      const trial = createLocalAlphaParityTrial({
        campaignId: "grader-v015",
        datasetPath,
        outputPath: path.join(root, "jobs")
      });
      const dockerExecutable = await writeFakeDockerExecutable(root);
      const fixture = await writeOfficialGraderHandoffJob(trial, {
        isResolved: true,
        omitIsResolved: true,
        pathTaskId: true,
        reward: 1
      });
      let launches = 0;
      let observedEnvelope: unknown;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: { PATH: path.dirname(dockerExecutable) },
        runCommand: async () => {
          launches += 1;
          return 0;
        },
        importEvidence: async () => {
          const result = await readJsonRecord(fixture.trialResultPath);
          observedEnvelope = (
            (result.verifier_result as Record<string, unknown>).metadata as Record<string, unknown>
          ).omega_alpha_parity_official_grader;
          throw new Error("grader-v015-import-observed");
        }
      })).rejects.toThrow("grader-v015-import-observed");

      expect(launches).toBe(0);
      expect(observedEnvelope).toEqual(fixture.expectedEnvelope);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a container-writable agent result as handoff authority", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-agent-handoff-"));
    try {
      const { trial, dockerExecutable } = await localAlphaParityCampaignTrial(
        root,
        "agent-handoff-rejected"
      );
      const fixture = await writeOfficialGraderHandoffJob(trial, {
        isResolved: true,
        reward: 1
      });
      await writeFile(
        path.join(trial.expectedRunDir, "task-a__attempt-0", "agent", "omega-tb-result.json"),
        JSON.stringify({
          agent_official_grader_handoff: fixture.handoff,
          parity_mode: parityMode()
        }),
        "utf8"
      );
      let importCalls = 0;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: { PATH: path.dirname(dockerExecutable) },
        runCommand: async () => 0,
        importEvidence: async () => {
          importCalls += 1;
          throw new Error("agent handoff reached importer");
        }
      })).rejects.toThrow(/rejects container-writable agent\/omega-tb-result\.json/i);

      expect(importCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a resolved pending handoff when the host sidecar is missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-missing-sidecar-"));
    try {
      const { trial, dockerExecutable } = await localAlphaParityCampaignTrial(
        root,
        "missing-host-sidecar"
      );
      await writeOfficialGraderHandoffJob(trial, {
        isResolved: true,
        reward: 1
      });
      await rm(
        path.join(
          trial.expectedRunDir,
          "task-a__attempt-0",
          TERMINAL_BENCH_HOST_HANDOFF_SIDECAR_NAME
        )
      );
      let importCalls = 0;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: { PATH: path.dirname(dockerExecutable) },
        runCommand: async () => 0,
        importEvidence: async () => {
          importCalls += 1;
          throw new Error("missing sidecar reached importer");
        }
      })).rejects.toThrow(/without its parent-owned host sidecar/i);

      expect(importCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a resolved grade when the private verifier authority is missing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-missing-authority-"));
    try {
      const { trial, dockerExecutable } = await localAlphaParityCampaignTrial(
        root,
        "missing-private-authority"
      );
      await writeOfficialGraderHandoffJob(trial, {
        isResolved: true,
        reward: 1
      });
      await rm(path.join(
        path.dirname(trial.expectedRunDir),
        ".omega-harbor-private-verifier",
        path.basename(trial.expectedRunDir),
        "task-a__attempt-0",
        "authority.json"
      ));
      let importCalls = 0;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: { PATH: path.dirname(dockerExecutable) },
        runCommand: async () => 0,
        importEvidence: async () => {
          importCalls += 1;
          throw new Error("missing authority reached importer");
        }
      })).rejects.toThrow(/private verifier authority/i);

      expect(importCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a self-consistent private authority whose reward differs from Harbor", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-reward-drift-"));
    try {
      const { trial, dockerExecutable } = await localAlphaParityCampaignTrial(
        root,
        "private-authority-reward-drift"
      );
      await writeOfficialGraderHandoffJob(trial, {
        isResolved: true,
        reward: 1
      });
      const authorityPath = path.join(
        path.dirname(trial.expectedRunDir),
        ".omega-harbor-private-verifier",
        path.basename(trial.expectedRunDir),
        "task-a__attempt-0",
        "authority.json"
      );
      const authority = JSON.parse(await readFile(authorityPath, "utf8")) as Record<
        string,
        unknown
      >;
      authority.rewards = { reward: 0 };
      const authorityBody = { ...authority };
      delete authorityBody.id;
      authority.id = `omega_harbor_authority_${
        createHash("sha256")
          .update(canonicalFixtureJson(authorityBody))
          .digest("hex")
          .slice(0, 20)
      }`;
      await writeFile(authorityPath, `${JSON.stringify(authority, null, 2)}\n`, "utf8");
      let importCalls = 0;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: { PATH: path.dirname(dockerExecutable) },
        runCommand: async () => 0,
        importEvidence: async () => {
          importCalls += 1;
          throw new Error("reward drift reached importer");
        }
      })).rejects.toThrow(/private verifier authority.*does not match/i);

      expect(importCalls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not add a pass envelope when a newly completed official grade failed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-grader-fail-"));
    try {
      const { trial, dockerExecutable } = await localAlphaParityCampaignTrial(root, "grader-fail");
      let launches = 0;
      let importerSawEnvelope = true;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: { PATH: path.dirname(dockerExecutable) },
        runCommand: async () => {
          launches += 1;
          await writeOfficialGraderHandoffJob(trial, {
            isResolved: false,
            reward: 0
          });
          return 0;
        },
        importEvidence: async () => {
          const result = await readJsonRecord(
            path.join(trial.expectedRunDir, "task-a__attempt-0", "result.json")
          );
          const verifierResult = result.verifier_result as Record<string, unknown>;
          const metadata = verifierResult.metadata as Record<string, unknown> | undefined;
          importerSawEnvelope = metadata !== undefined &&
            Object.prototype.hasOwnProperty.call(
              metadata,
              "omega_alpha_parity_official_grader"
            );
          throw new Error("grader-fail-import-observed");
        }
      })).rejects.toThrow("grader-fail-import-observed");

      expect(launches).toBe(1);
      expect(importerSawEnvelope).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite a conflicting official-grader envelope", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-grader-conflict-"));
    try {
      const { trial, dockerExecutable } = await localAlphaParityCampaignTrial(
        root,
        "grader-conflict"
      );
      const fixture = await writeOfficialGraderHandoffJob(trial, {
        isResolved: true,
        reward: 1,
        existingEnvelope: {
          protocol: "omega-alpha-parity-official-grader-result/v1",
          authority: "another-grader/v1",
          status: "passed"
        }
      });
      let importCalls = 0;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: { PATH: path.dirname(dockerExecutable) },
        runCommand: async () => 0,
        importEvidence: async () => {
          importCalls += 1;
          throw new Error("conflicting envelope reached importer");
        }
      })).rejects.toThrow(/will not overwrite a conflicting official-grader envelope/i);

      expect(importCalls).toBe(0);
      const result = await readJsonRecord(fixture.trialResultPath);
      expect(
        ((result.verifier_result as Record<string, unknown>).metadata as Record<string, unknown>)
          .omega_alpha_parity_official_grader
      ).toEqual({
        protocol: "omega-alpha-parity-official-grader-result/v1",
        authority: "another-grader/v1",
        status: "passed"
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("imports a completed matching Harbor job without launching it again", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-resume-"));
    try {
      const jobs = path.join(root, "jobs");
      const manifest = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: process.execPath,
        agent: "omega",
        model: "openai/test",
        dataset: "terminal-bench@2.0",
        outputPath: jobs,
        taskIds: ["task-a"],
        agentKwargs: ["omega_agent_parity=1"]
      });
      const plan = createTerminalBenchOfficialCampaignPlan({
        campaignId: "resume-safe",
        manifest,
        totalTrials: 1,
        concurrency: 1,
        expectedAgentParityFingerprint: PARITY_FINGERPRINT
      });
      const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);
      await mkdir(trial.expectedRunDir, { recursive: true });
      await writeFile(path.join(trial.expectedRunDir, "config.json"), JSON.stringify({
        job_name: trial.jobName,
        jobs_dir: trial.manifest.outputPath,
        datasets: [{
          name: trial.manifest.datasetName,
          version: trial.manifest.datasetVersion,
          task_names: [trial.taskId],
          exclude_task_names: []
        }],
        agents: [{ name: "omega", model_name: "openai/test" }],
        n_attempts: 1,
        n_concurrent_trials: 1
      }), "utf8");
      await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
        finished_at: "2026-07-16T00:01:00.000Z",
        n_total_trials: 1
      }), "utf8");
      const trialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
      await mkdir(trialDir);
      await writeFile(path.join(trialDir, "result.json"), JSON.stringify({
        task_id: trial.taskId,
        trial_name: "task-a__attempt-0",
        is_resolved: true,
        agent_parity: parityEvidence(),
        parity_mode: parityMode(),
        alpha_launch_manifest: alphaLaunchManifest()
      }), "utf8");

      let launches = 0;
      const result = await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      });

      expect(launches).toBe(0);
      expect(result.evidence.summary).toMatchObject({
        totalTrials: 1,
        resolvedTrials: 1,
        agentParityStatus: "passed"
      });
      expect(result.receipt).toMatchObject({
        status: "succeeded",
        expectedRunDir: trial.expectedRunDir,
        integrity: { imported: true, agentParity: { status: "passed" } },
        metadata: { recoveredExistingHarborJob: true }
      });
      await expect(access(path.join(trial.expectedRunDir, "omega-official-campaign-evidence.json"))).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not launch or resume an unfinished matching Harbor job by default", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-active-"));
    try {
      const { trial } = await campaignTrial(root, "active-owner");
      await writeJobConfig(trial);
      await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
        finished_at: null,
        n_total_trials: 1
      }), "utf8");
      const preservedMarker = path.join(trial.expectedRunDir, "active-job.marker");
      await writeFile(preservedMarker, "preserve", "utf8");

      let invocations = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runCommand: async () => {
          invocations += 1;
          return 0;
        }
      })).rejects.toThrow(/refusing to resume without an explicit dead-owner assertion/i);

      expect(invocations).toBe(0);
      await expect(access(preservedMarker)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resumes an unfinished matching Harbor job only with an explicit dead-owner proof", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-unfinished-"));
    try {
      const { trial } = await campaignTrial(root, "unfinished-resume");
      await writeJobConfig(trial);
      await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
        finished_at: null,
        n_total_trials: 1
      }), "utf8");
      const preservedMarker = path.join(trial.expectedRunDir, "pre-existing-job.marker");
      await writeFile(preservedMarker, "preserve", "utf8");

      let invocations = 0;
      const result = await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        resumeDeadOwner: true,
        proveHarborJobOwnerDead: async () => true,
        runCommand: async (input) => {
          invocations += 1;
          expect(input.executable).toBe(trial.manifest.executable);
          expect(input.args).toEqual(["job", "resume", "--job-path", trial.expectedRunDir]);
          expect(input.args).not.toEqual(trial.manifest.args);

          await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
            finished_at: "2026-07-16T00:02:00.000Z",
            n_total_trials: 1
          }), "utf8");
          const trialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
          await mkdir(trialDir);
          await writeFile(path.join(trialDir, "result.json"), JSON.stringify({
            task_id: trial.taskId,
            trial_name: "task-a__attempt-0",
            is_resolved: true,
            agent_parity: parityEvidence(),
            parity_mode: parityMode(),
            alpha_launch_manifest: alphaLaunchManifest()
          }), "utf8");
          return 0;
        },
        sleep: async () => {
          throw new Error("Unfinished Harbor job was polled without being resumed.");
        }
      });

      expect(invocations).toBe(1);
      expect(result.evidence.summary).toMatchObject({
        totalTrials: 1,
        resolvedTrials: 1,
        agentParityStatus: "passed"
      });
      expect(result.receipt).toMatchObject({
        status: "succeeded",
        command: [trial.manifest.executable, "job", "resume", "--job-path", trial.expectedRunDir],
        expectedRunDir: trial.expectedRunDir,
        metadata: {
          operation: "resumed",
          recoveredExistingHarborJob: false,
          importedFromOfficialHarborArtifacts: true
        }
      });
      await expect(access(preservedMarker)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("archives an ungraded exhausted provider transport job before relaunching the same pinned manifest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-transport-recovery-"));
    try {
      const { trial } = await campaignTrial(root, "transport-recovery");
      await writeJobConfig(trial);
      await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
        finished_at: "2026-07-16T00:01:00.000Z",
        n_total_trials: 1
      }), "utf8");
      const staleTrialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
      await mkdir(staleTrialDir);
      await writeFile(path.join(staleTrialDir, "result.json"), JSON.stringify({
        task_id: trial.taskId,
        trial_name: "task-a__attempt-0",
        exception_info: { exception_type: "RuntimeError" },
        agent_result: {
          metadata: {
            omega_bridge: {
              code_worker: {
                attempts: [{
                  error: "fetch failed",
                  failure: { causeCode: "ERR_HTTP2_INVALID_SESSION" }
                }]
              },
              bridge_progress: {
                stage: "bridge_failed",
                events: [
                  { stage: "code_worker_process_transient_failure_exhausted", maxProcessRetries: 0 },
                  { stage: "bridge_failed" }
                ]
              }
            }
          }
        }
      }), "utf8");
      const staleEvidence = await importTerminalBenchOfficialRunEvidence({
        runDir: trial.expectedRunDir,
        manifest: trial.manifest
      });

      let launches = 0;
      const result = await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async (input) => {
          launches += 1;
          expect(input.args).toEqual(trial.manifest.args);
          expect(input.args).not.toContain("omega_code_worker_process_retry_count=1");
          await writeJobConfig(trial);
          await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
            finished_at: "2026-07-16T00:02:00.000Z",
            n_total_trials: 1
          }), "utf8");
          const freshTrialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
          await mkdir(freshTrialDir);
          await writeFile(path.join(freshTrialDir, "result.json"), JSON.stringify({
            task_id: trial.taskId,
            trial_name: "task-a__attempt-0",
            is_resolved: true,
            agent_parity: parityEvidence(),
            parity_mode: parityMode(),
            alpha_launch_manifest: alphaLaunchManifest()
          }), "utf8");
          return 0;
        }
      });

      expect(launches).toBe(1);
      expect(result.evidence.summary).toMatchObject({ resolvedTrials: 1, agentParityStatus: "passed" });
      expect(result.receipt.metadata).toMatchObject({
        operation: "provider_transport_recovery",
        recoveredExistingHarborJob: false,
        providerTransportRecovery: true
      });
      const archivedJobs = (await readdir(path.dirname(trial.expectedRunDir))).filter((entry) =>
        entry.startsWith(`${path.basename(trial.expectedRunDir)}.ungraded-provider-transport-`)
      );
      expect(archivedJobs).toHaveLength(1);
      const archivedRunDir = path.join(path.dirname(trial.expectedRunDir), archivedJobs[0]!);
      const archivedEvidence = await importTerminalBenchOfficialRunEvidence({
        runDir: archivedRunDir,
        manifest: trial.manifest
      });
      expect(result.receipt.metadata).toMatchObject({
        archivedRunDir,
        previousEvidenceId: archivedEvidence.id
      });
      expect(archivedEvidence.id).not.toBe(staleEvidence.id);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves a provider-transport failure untouched when the installed runtime fingerprint mismatches", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-transport-fingerprint-"));
    try {
      const { trial } = await campaignTrial(root, "transport-fingerprint");
      await writeProviderTransportFailureJob(trial);
      const preservedResult = path.join(trial.expectedRunDir, "task-a__attempt-0", "result.json");

      let launches = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: "b".repeat(64),
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      })).rejects.toThrow(/provider_transport_recovery runtime fingerprint mismatch/i);

      expect(launches).toBe(0);
      await expect(access(preservedResult)).resolves.toBeUndefined();
      await expect(access(archiveLineagePath(trial.expectedRunDir))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await readdir(path.dirname(trial.expectedRunDir))).filter((entry) =>
        entry.startsWith(`${path.basename(trial.expectedRunDir)}.ungraded-provider-transport-`)
      )).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("archives a resolved job with invalid strict agent parity before relaunching the same pinned manifest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-parity-recovery-"));
    try {
      const { trial } = await campaignTrial(root, "parity-recovery");
      await writeJobConfig(trial);
      await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
        finished_at: "2026-07-16T00:01:00.000Z",
        n_total_trials: 1
      }), "utf8");
      const staleTrialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
      await mkdir(staleTrialDir);
      const staleTrialResult = `${JSON.stringify({
        task_id: trial.taskId,
        trial_name: "task-a__attempt-0",
        is_resolved: true
      })}\n`;
      await writeFile(path.join(staleTrialDir, "result.json"), staleTrialResult, "utf8");

      const staleEvidence = await importTerminalBenchOfficialRunEvidence({
        runDir: trial.expectedRunDir,
        manifest: trial.manifest
      });
      expect(staleEvidence.summary).toMatchObject({
        totalTrials: 1,
        resolvedTrials: 1,
        agentParityStatus: "failed",
        agentParityMissingCount: 1
      });

      let launches = 0;
      const result = await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async (input) => {
          launches += 1;
          expect(input.executable).toBe(trial.manifest.executable);
          expect(input.args).toEqual(trial.manifest.args);

          await writeJobConfig(trial);
          await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
            finished_at: "2026-07-16T00:02:00.000Z",
            n_total_trials: 1
          }), "utf8");
          const freshTrialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
          await mkdir(freshTrialDir);
          await writeFile(path.join(freshTrialDir, "result.json"), JSON.stringify({
            task_id: trial.taskId,
            trial_name: "task-a__attempt-0",
            is_resolved: true,
            agent_parity: parityEvidence(),
            parity_mode: parityMode(),
            alpha_launch_manifest: alphaLaunchManifest()
          }), "utf8");
          return 0;
        }
      });

      expect(launches).toBe(1);
      expect(result.evidence.summary).toMatchObject({
        totalTrials: 1,
        resolvedTrials: 1,
        agentParityStatus: "passed"
      });
      expect(result.receipt).toMatchObject({
        status: "succeeded",
        expectedRunDir: trial.expectedRunDir,
        integrity: { imported: true, agentParity: { status: "passed" } },
        metadata: {
          operation: "agent_parity_recovery",
          recoveredExistingHarborJob: false,
          agentParityRecovery: true,
          importedFromOfficialHarborArtifacts: true
        }
      });

      const archivedJobs = (await readdir(path.dirname(trial.expectedRunDir))).filter((entry) =>
        entry.startsWith(`${path.basename(trial.expectedRunDir)}.invalid-agent-parity-`)
      );
      expect(archivedJobs).toHaveLength(1);
      const archivedTrialResult = path.join(
        path.dirname(trial.expectedRunDir),
        archivedJobs[0]!,
        "task-a__attempt-0",
        "result.json"
      );
      await expect(readFile(archivedTrialResult, "utf8")).resolves.toBe(staleTrialResult);
      const archivedRunDir = path.dirname(path.dirname(archivedTrialResult));
      const archivedEvidence = await importTerminalBenchOfficialRunEvidence({
        runDir: archivedRunDir,
        manifest: trial.manifest
      });
      expect(result.receipt.metadata).toMatchObject({
        archivedRunDir,
        previousEvidenceId: archivedEvidence.id
      });
      expect(archivedEvidence.id).not.toBe(staleEvidence.id);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves invalid-parity artifacts untouched when runtime fingerprint authorization is absent or mismatched", async () => {
    const cases = [
      {
        name: "missing installed fingerprint",
        expectedFingerprint: PARITY_FINGERPRINT,
        runtimeFingerprint: undefined,
        error: /installed runtime fingerprint to be explicitly supplied/i
      },
      {
        name: "mismatched installed fingerprint",
        expectedFingerprint: PARITY_FINGERPRINT,
        runtimeFingerprint: "b".repeat(64),
        error: /runtime fingerprint mismatch/i
      },
      {
        name: "missing campaign pin",
        expectedFingerprint: null,
        runtimeFingerprint: PARITY_FINGERPRINT,
        error: /campaign-pinned expected runtime fingerprint/i
      }
    ] as const;

    for (const fixture of cases) {
      const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-parity-blocked-"));
      try {
        const { trial } = await campaignTrial(root, fixture.name.replaceAll(" ", "-"), fixture.expectedFingerprint);
        await writeJobConfig(trial);
        await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
          finished_at: "2026-07-16T00:01:00.000Z",
          n_total_trials: 1
        }), "utf8");
        const staleTrialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
        await mkdir(staleTrialDir);
        const staleTrialResult = path.join(staleTrialDir, "result.json");
        await writeFile(staleTrialResult, JSON.stringify({
          task_id: trial.taskId,
          trial_name: "task-a__attempt-0",
          is_resolved: true
        }), "utf8");

        let launches = 0;
        await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
          inheritOutput: false,
          ...(fixture.runtimeFingerprint !== undefined
            ? { runtimeAgentParityFingerprint: fixture.runtimeFingerprint }
            : {}),
          runCommand: async () => {
            launches += 1;
            return 0;
          }
        })).rejects.toThrow(fixture.error);

        expect(launches).toBe(0);
        await expect(access(staleTrialResult)).resolves.toBeUndefined();
        expect((await readdir(path.dirname(trial.expectedRunDir))).filter((entry) =>
          entry.startsWith(`${path.basename(trial.expectedRunDir)}.invalid-agent-parity-`)
        )).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it("validates the trusted installed runtime fingerprint before a new launch", async () => {
    const cases = [
      {
        name: "missing-runtime",
        expectedFingerprint: PARITY_FINGERPRINT,
        runtimeFingerprint: undefined,
        error: /installed runtime fingerprint to be explicitly supplied/i
      },
      {
        name: "mismatched-runtime",
        expectedFingerprint: PARITY_FINGERPRINT,
        runtimeFingerprint: "b".repeat(64),
        error: /runtime fingerprint mismatch/i
      },
      {
        name: "missing-plan-pin",
        expectedFingerprint: null,
        runtimeFingerprint: PARITY_FINGERPRINT,
        error: /campaign-pinned expected runtime fingerprint/i
      }
    ] as const;

    for (const fixture of cases) {
      const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-new-fingerprint-"));
      try {
        const { trial } = await campaignTrial(root, fixture.name, fixture.expectedFingerprint);
        let launches = 0;
        await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
          inheritOutput: false,
          ...(fixture.runtimeFingerprint !== undefined
            ? { runtimeAgentParityFingerprint: fixture.runtimeFingerprint }
            : {}),
          runCommand: async () => {
            launches += 1;
            return 0;
          }
        })).rejects.toThrow(fixture.error);

        expect(launches).toBe(0);
        await expect(access(trial.expectedRunDir)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(access(jobClaimPath(trial.expectedRunDir))).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it("sanitizes ambient code-loading environment while preserving bound runner, OAuth, and Docker values", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-sanitized-env-"));
    try {
      const boundPath = process.env.PATH;
      if (boundPath === undefined) {
        throw new Error("Test requires a PATH containing the Harbor executable.");
      }
      const { trial } = await campaignTrial(root, "sanitized-env", PARITY_FINGERPRINT, [
        `PATH=${boundPath}`,
        "PYTHONPATH=/manifest/omega-agent",
        "BOUND_RUNNER_VALUE=manifest"
      ]);

      await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: {
          PATH: "/ambient/bin",
          HOME: "/home/operator",
          TMPDIR: "/tmp/operator",
          LANG: "C.UTF-8",
          DOCKER_HOST: "unix:///run/user/1000/docker.sock",
          DOCKER_CONFIG: "/home/operator/.docker",
          XDG_RUNTIME_DIR: "/run/user/1000",
          OMEGA_TB_AUTH_MODE: "oauth",
          OMEGA_TB_OAUTH_TOKEN: "oauth-access",
          OMEGA_TB_OAUTH_ACCOUNT_ID: "oauth-account",
          OMEGA_TB_OAUTH_REFRESH: "oauth-refresh",
          OPENAI_API_KEY: "api-secret",
          PYTHONPATH: "/ambient/unbound-python",
          NODE_OPTIONS: "--require=/ambient/inject.cjs",
          PYTHONHOME: "/ambient/python-home",
          BASH_ENV: "/ambient/bash-env",
          LD_PRELOAD: "/ambient/preload.so",
          UNBOUND_CAMPAIGN_VALUE: "drop-me",
          BOUND_RUNNER_VALUE: "ambient"
        },
        runCommand: async (input) => {
          expect(input.environment).toEqual({
            PATH: boundPath,
            HOME: "/home/operator",
            TMPDIR: "/tmp/operator",
            LANG: "C.UTF-8",
            DOCKER_HOST: "unix:///run/user/1000/docker.sock",
            DOCKER_CONFIG: "/home/operator/.docker",
            XDG_RUNTIME_DIR: "/run/user/1000",
            OMEGA_TB_AUTH_MODE: "oauth",
            OMEGA_TB_OAUTH_TOKEN: "oauth-access",
            OMEGA_TB_OAUTH_ACCOUNT_ID: "oauth-account",
            OMEGA_TB_OAUTH_REFRESH: "oauth-refresh",
            OPENAI_API_KEY: "api-secret",
            PYTHONPATH: [
              "/manifest/omega-agent",
              path.dirname(trial.manifest.verifierIsolation!.modulePath)
            ].join(path.delimiter),
            BOUND_RUNNER_VALUE: "manifest"
          });
          expect(input.environment).not.toHaveProperty("NODE_OPTIONS");
          expect(input.environment).not.toHaveProperty("PYTHONHOME");
          expect(input.environment).not.toHaveProperty("BASH_ENV");
          expect(input.environment).not.toHaveProperty("LD_PRELOAD");
          expect(input.environment).not.toHaveProperty("UNBOUND_CAMPAIGN_VALUE");
          await writeSuccessfulJob(trial);
          return 0;
        }
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("suppresses child output when OAuth values are available to a child that prints them", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-oauth-output-"));
    try {
      const { trial } = await campaignTrial(root, "oauth-output");
      const oauthValues = {
        OMEGA_TB_OAUTH_TOKEN: "oauth-access",
        OMEGA_TB_OAUTH_REFRESH: "oauth-refresh",
        OMEGA_TB_OAUTH_ACCOUNT_ID: "oauth-account"
      };
      await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        environment: oauthValues,
        runCommand: async (input) => {
          const childOutput = Object.values(oauthValues).join("\n");
          expect(input.inheritOutput).toBe(false);
          expect(input.inheritOutput ? childOutput : "").not.toContain(oauthValues.OMEGA_TB_OAUTH_TOKEN);
          expect(input.inheritOutput ? childOutput : "").not.toContain(oauthValues.OMEGA_TB_OAUTH_REFRESH);
          expect(input.inheritOutput ? childOutput : "").not.toContain(oauthValues.OMEGA_TB_OAUTH_ACCOUNT_ID);
          await writeSuccessfulJob(trial);
          return 0;
        }
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("allows only one concurrent launcher for the same expected run directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-job-claim-race-"));
    try {
      const { trial } = await campaignTrial(root, "job-claim-race");
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let releaseFirst!: () => void;
      const firstMayFinish = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let launches = 0;
      const first = executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          launches += 1;
          markStarted();
          await firstMayFinish;
          await writeSuccessfulJob(trial);
          return 0;
        }
      });
      await started;

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      })).rejects.toThrow(/claimed.*refuse concurrent launch/i);

      releaseFirst();
      await first;
      expect(launches).toBe(1);
      await expect(access(jobClaimPath(trial.expectedRunDir))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a live claim and reclaims a same-host dead owner only with explicit authorization", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-dead-claim-"));
    try {
      const { trial } = await campaignTrial(root, "dead-claim");
      await writeJobClaim(trial, process.pid);

      let launches = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        resumeDeadOwner: true,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      })).rejects.toThrow(/live owner process/i);
      expect(launches).toBe(0);

      await writeJobClaim(trial, 2_000_000_000, true);
      const result = await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        resumeDeadOwner: true,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          launches += 1;
          await writeSuccessfulJob(trial);
          return 0;
        }
      });

      expect(launches).toBe(1);
      expect(result.receipt.metadata).toMatchObject({ operation: "new" });
      await expect(access(jobClaimPath(trial.expectedRunDir))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not resume an orphan Harbor child merely because its campaign parent claim is dead", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-orphan-child-"));
    try {
      const { trial } = await campaignTrial(root, "orphan-child");
      await writeJobConfig(trial);
      await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
        finished_at: null,
        n_total_trials: 1
      }), "utf8");
      await writeJobClaim(trial, 2_000_000_000);

      let ownershipProofs = 0;
      let resumes = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        resumeDeadOwner: true,
        proveHarborJobOwnerDead: async ({ jobPath }) => {
          ownershipProofs += 1;
          expect(jobPath).toBe(trial.expectedRunDir);
          // The campaign parent is gone, but its detached Harbor child remains alive.
          return false;
        },
        runCommand: async () => {
          resumes += 1;
          return 0;
        }
      })).rejects.toThrow(/ownership proof did not establish.*refusing to resume/i);

      expect(ownershipProofs).toBe(1);
      expect(resumes).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never duplicates a recovery across the durable-dispatch crash window and only resumes an attached job explicitly", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-lineage-restart-"));
    try {
      const { trial } = await campaignTrial(root, "lineage-restart");
      await writeProviderTransportFailureJob(trial);
      const staleEvidence = await importTerminalBenchOfficialRunEvidence({
        runDir: trial.expectedRunDir,
        manifest: trial.manifest
      });

      let ambiguousLaunches = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          ambiguousLaunches += 1;
          await expect(access(trial.expectedRunDir)).rejects.toMatchObject({ code: "ENOENT" });
          const dispatched = JSON.parse(await readFile(archiveLineagePath(trial.expectedRunDir), "utf8")) as {
            phase: string;
          };
          expect(dispatched.phase).toBe("recovery_launch_dispatched");
          throw new Error("simulated ambiguous failure after recovery dispatch");
        }
      })).rejects.toThrow(/simulated ambiguous failure after recovery dispatch/i);
      expect(ambiguousLaunches).toBe(1);

      const persistedLineage = JSON.parse(await readFile(archiveLineagePath(trial.expectedRunDir), "utf8")) as {
        archivedRunDir: string;
        previousEvidenceId: string;
        sourceEvidenceId: string;
        operation: string;
        phase: string;
      };
      expect(persistedLineage).toMatchObject({
        sourceEvidenceId: staleEvidence.id,
        operation: "provider_transport_recovery",
        phase: "recovery_launch_dispatched"
      });
      await expect(access(persistedLineage.archivedRunDir)).resolves.toBeUndefined();
      const archivedEvidence = await importTerminalBenchOfficialRunEvidence({
        runDir: persistedLineage.archivedRunDir,
        manifest: trial.manifest
      });
      expect(persistedLineage.previousEvidenceId).toBe(archivedEvidence.id);

      let duplicateLaunches = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        resumeDeadOwner: true,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          duplicateLaunches += 1;
          return 0;
        }
      })).rejects.toThrow(/durably recorded as dispatched.*refusing an ambiguous duplicate launch/i);
      expect(duplicateLaunches).toBe(0);

      await rm(archiveLineagePath(trial.expectedRunDir));
      await expect(access(trial.expectedRunDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          duplicateLaunches += 1;
          return 0;
        }
      })).rejects.toThrow(/archived recovery siblings without an archive lineage sidecar.*refusing an ambiguous duplicate launch/i);
      expect(duplicateLaunches).toBe(0);
      await writeFile(
        archiveLineagePath(trial.expectedRunDir),
        `${JSON.stringify(persistedLineage)}\n`,
        "utf8"
      );

      await writeJobConfig(trial);
      await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
        finished_at: null,
        n_total_trials: 1
      }), "utf8");
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          duplicateLaunches += 1;
          return 0;
        }
      })).rejects.toThrow(/refusing to resume without an explicit dead-owner assertion/i);
      expect(duplicateLaunches).toBe(0);

      let resumeInvocations = 0;
      const recovered = await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        resumeDeadOwner: true,
        proveHarborJobOwnerDead: async () => true,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async (input) => {
          resumeInvocations += 1;
          expect(input.args).toEqual(["job", "resume", "--job-path", trial.expectedRunDir]);
          expect(input.args).not.toEqual(trial.manifest.args);
          await writeSuccessfulJob(trial);
          return 0;
        }
      });

      expect(resumeInvocations).toBe(1);
      expect(recovered.receipt.metadata).toMatchObject({
        operation: "provider_transport_recovery",
        providerTransportRecovery: true,
        archivedRunDir: persistedLineage.archivedRunDir,
        previousEvidenceId: archivedEvidence.id
      });
      expect((await readdir(path.dirname(trial.expectedRunDir))).filter((entry) =>
        entry.startsWith(`${path.basename(trial.expectedRunDir)}.ungraded-provider-transport-`)
      )).toHaveLength(1);
      await expect(access(jobClaimPath(trial.expectedRunDir))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed instead of overwriting lineage when a replacement also needs recovery", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-second-recovery-"));
    try {
      const { trial } = await campaignTrial(root, "second-recovery");
      await writeProviderTransportFailureJob(trial);

      await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          await writeProviderTransportFailureJob(trial);
          return 0;
        }
      });
      const lineageBefore = await readFile(archiveLineagePath(trial.expectedRunDir), "utf8");

      let launches = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      })).rejects.toThrow(/refusing a second recovery that would replace history/i);

      expect(launches).toBe(0);
      await expect(readFile(archiveLineagePath(trial.expectedRunDir), "utf8")).resolves.toBe(lineageBefore);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed when an archived recovery sibling remains after its lineage sidecar is deleted", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-missing-lineage-"));
    try {
      const { trial } = await campaignTrial(root, "missing-lineage");
      await writeProviderTransportFailureJob(trial);
      await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          await writeProviderTransportFailureJob(trial);
          return 0;
        }
      });
      await rm(archiveLineagePath(trial.expectedRunDir));

      let launches = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      })).rejects.toThrow(/archived recovery siblings without an archive lineage sidecar.*refusing a second recovery/i);

      expect(launches).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reimports a successful recovered job without claiming that the new process launched recovery", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-reimport-recovery-"));
    try {
      const { trial } = await campaignTrial(root, "reimport-recovery");
      await writeProviderTransportFailureJob(trial);

      const recovered = await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          await writeSuccessfulJob(trial);
          return 0;
        }
      });
      expect(recovered.receipt.metadata).toMatchObject({
        operation: "provider_transport_recovery",
        recoveredExistingHarborJob: false
      });

      let relaunches = 0;
      const reimported = await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          relaunches += 1;
          return 0;
        }
      });

      expect(relaunches).toBe(0);
      expect(reimported.receipt.metadata).toMatchObject({
        operation: "recovered",
        recoveredExistingHarborJob: true,
        archivedRunDir: recovered.receipt.metadata?.archivedRunDir,
        previousEvidenceId: recovered.receipt.metadata?.previousEvidenceId
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects archive lineage traversal instead of following an archive outside the job sibling set", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-lineage-traversal-"));
    try {
      const { trial } = await campaignTrial(root, "lineage-traversal");
      await writeProviderTransportFailureJob(trial);
      await writeFile(archiveLineagePath(trial.expectedRunDir), `${JSON.stringify({
        ...archiveLineageFixture(trial),
        archivedRunDir: path.join(path.dirname(trial.expectedRunDir), "..", "escaped-job")
      })}\n`, "utf8");

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => 0
      })).rejects.toThrow(/not a normalized direct sibling/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects symbolic links for Harbor job sources, archives, and lineage", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-symlink-"));
    try {
      const { trial: sourceTrial } = await campaignTrial(root, "symlink-source");
      const sourceTarget = `${sourceTrial.expectedRunDir}.target`;
      await mkdir(sourceTarget, { recursive: true });
      await symlink(sourceTarget, sourceTrial.expectedRunDir, "dir");
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(sourceTrial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => 0
      })).rejects.toThrow(/job source must not be a symbolic link/i);

      const { trial: archiveTrial } = await campaignTrial(root, "symlink-archive");
      const archivePath = `${archiveTrial.expectedRunDir}.ungraded-provider-transport-fixture`;
      const archiveTarget = `${archivePath}.target`;
      await mkdir(archiveTarget, { recursive: true });
      await symlink(archiveTarget, archivePath, "dir");
      await writeFile(archiveLineagePath(archiveTrial.expectedRunDir), `${JSON.stringify({
        ...archiveLineageFixture(archiveTrial),
        archivedRunDir: archivePath,
        phase: "archived",
        previousEvidenceId: "evidence-id"
      })}\n`, "utf8");
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(archiveTrial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => 0
      })).rejects.toThrow(/job archive must not be a symbolic link/i);

      const { trial: lineageTrial } = await campaignTrial(root, "symlink-lineage");
      const lineageTarget = `${archiveLineagePath(lineageTrial.expectedRunDir)}.target`;
      await writeFile(lineageTarget, `${JSON.stringify(archiveLineageFixture(lineageTrial))}\n`, "utf8");
      await symlink(lineageTarget, archiveLineagePath(lineageTrial.expectedRunDir));
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(lineageTrial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => 0
      })).rejects.toThrow(/archive lineage must not be a symbolic link/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed without deleting an active legacy bare recovery lock", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-stranded-recovery-"));
    try {
      const { trial } = await campaignTrial(root, "stranded-recovery");
      await writeJobClaim(trial, 2_000_000_000);
      const recoveryLockPath = `${jobClaimPath(trial.expectedRunDir)}.recovery`;
      await mkdir(recoveryLockPath);
      const activeOwnerMarker = path.join(recoveryLockPath, "active-owner.marker");
      await writeFile(activeOwnerMarker, "owner cannot be proven dead", "utf8");

      let launches = 0;
      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => 0
      })).rejects.toThrow(/claimed/i);

      await expect(executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        resumeDeadOwner: true,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        runCommand: async () => {
          launches += 1;
          return 0;
        }
      })).rejects.toThrow(/legacy bare recovery lock.*owner cannot be proven dead.*remove it manually/i);
      expect(launches).toBe(0);
      await expect(readFile(activeOwnerMarker, "utf8")).resolves.toBe("owner cannot be proven dead");
      await expect(access(jobClaimPath(trial.expectedRunDir))).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("syncs archive and recovery-dispatch lineage before launching replacement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-harbor-lineage-durability-"));
    try {
      const { trial } = await campaignTrial(root, "lineage-durability");
      await writeProviderTransportFailureJob(trial);
      const events: string[] = [];

      await executeTerminalBenchOfficialCampaignHarborTrial(trial, {
        inheritOutput: false,
        runtimeAgentParityFingerprint: PARITY_FINGERPRINT,
        onLineageDurabilitySync: ({ kind, path: syncedPath }) => {
          events.push(kind === "directory" ? "directory" : `file:${path.basename(syncedPath)}`);
        },
        runCommand: async () => {
          events.push("launch");
          await writeSuccessfulJob(trial);
          return 0;
        }
      });

      expect(events).toHaveLength(10);
      expect(events.slice(0, 3)).toEqual([
        `file:${path.basename(archiveLineagePath(trial.expectedRunDir))}`,
        "directory",
        "directory"
      ]);
      expect(events.slice(3, 6)).toEqual([
        expect.stringMatching(/^file:.*\.tmp$/),
        "directory",
        "directory"
      ]);
      expect(events.slice(6)).toEqual([
        expect.stringMatching(/^file:.*\.tmp$/),
        "directory",
        "directory",
        "launch"
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function campaignTrial(
  root: string,
  campaignId: string,
  expectedFingerprint: string | null = PARITY_FINGERPRINT,
  runnerEnv: readonly string[] = []
) {
  const jobs = path.join(root, "jobs");
  const manifest = createTerminalBenchOfficialRunManifest({
    runner: "harbor",
    harborExecutable: process.execPath,
    agent: "omega",
    model: "openai/test",
    dataset: "terminal-bench@2.0",
    outputPath: jobs,
    taskIds: ["task-a"],
    agentKwargs: ["omega_agent_parity=1"],
    ...(runnerEnv.length > 0 ? { runnerEnv } : {})
  });
  const plan = createTerminalBenchOfficialCampaignPlan({
    campaignId,
    manifest,
    totalTrials: 1,
    concurrency: 1,
    ...(expectedFingerprint !== null ? { expectedAgentParityFingerprint: expectedFingerprint } : {})
  });
  return { trial: expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!) };
}

async function writeLocalTaskFixture(datasetPath: string, taskId: string): Promise<void> {
  const taskRoot = path.join(datasetPath, taskId);
  await mkdir(path.join(taskRoot, "tests"), { recursive: true });
  await writeFile(path.join(taskRoot, "instruction.md"), "Complete the local task.\n", "utf8");
  await writeFile(path.join(taskRoot, "task.toml"), [
    'schema_version = "1.1"',
    "",
    "[verifier]",
    "timeout_sec = 30.0",
    "",
    "[agent]",
    "timeout_sec = 30.0",
    "",
    "[environment]",
    'docker_image = "example/task:20260723"',
    "allow_internet = false",
    ""
  ].join("\n"), "utf8");
  await writeFile(path.join(taskRoot, "tests", "test.sh"), "#!/bin/sh\nexit 0\n", "utf8");
}

async function localAlphaParityCampaignTrial(
  root: string,
  campaignId: string
): Promise<{
  readonly trial: ReturnType<typeof expandTerminalBenchOfficialCampaignTrial>;
  readonly dockerExecutable: string;
}> {
  const datasetPath = path.join(root, "dataset");
  await writeLocalTaskFixture(datasetPath, "task-a");
  const dockerExecutable = await writeFakeDockerExecutable(root);
  return {
    trial: createLocalAlphaParityTrial({
      campaignId,
      datasetPath,
      outputPath: path.join(root, "jobs")
    }),
    dockerExecutable
  };
}

async function writeFakeDockerExecutable(root: string): Promise<string> {
  const bin = path.join(root, "bin");
  const executable = path.join(bin, "docker");
  await mkdir(bin, { recursive: true });
  await writeFile(executable, FAKE_DOCKER_CONTENT, "utf8");
  await chmod(executable, 0o700);
  return realpath(executable);
}

function createLocalAlphaParityTrial(input: {
  readonly campaignId: string;
  readonly datasetPath: string;
  readonly outputPath: string;
  readonly runnerEnv?: readonly string[];
}): ReturnType<typeof expandTerminalBenchOfficialCampaignTrial> {
  const manifest = createTerminalBenchOfficialRunManifest({
    runner: "harbor",
    harborExecutable: process.execPath,
    agent: "omega",
    model: "openai/test",
    dataset: "terminal-bench@2.1",
    datasetPath: input.datasetPath,
    outputPath: input.outputPath,
    taskIds: ["task-a"],
    agentKwargs: ["omega_agent_parity=1"],
    runnerEnv: input.runnerEnv
  });
  const plan = createTerminalBenchOfficialCampaignPlan({
    campaignId: input.campaignId,
    manifest,
    totalTrials: 1,
    concurrency: 1,
    expectedAgentParityFingerprint: PARITY_FINGERPRINT
  });
  return expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);
}

async function writeJobConfig(trial: ReturnType<typeof expandTerminalBenchOfficialCampaignTrial>): Promise<void> {
  await mkdir(trial.expectedRunDir, { recursive: true });
  await writeFile(path.join(trial.expectedRunDir, "config.json"), JSON.stringify({
    job_name: trial.jobName,
    jobs_dir: trial.manifest.outputPath,
    datasets: [{
      ...(trial.manifest.datasetPath === undefined
        ? {
            name: trial.manifest.datasetName,
            version: trial.manifest.datasetVersion
          }
        : { path: trial.manifest.datasetPath }),
      task_names: [trial.taskId],
      exclude_task_names: []
    }],
    agents: [{ name: "omega", model_name: "openai/test" }],
    n_attempts: 1,
    n_concurrent_trials: 1
  }), "utf8");
}

async function writeOfficialGraderHandoffJob(
  trial: ReturnType<typeof expandTerminalBenchOfficialCampaignTrial>,
  options: {
    readonly isResolved: boolean;
    readonly omitIsResolved?: boolean;
    readonly pathTaskId?: boolean;
    readonly reward: number;
    readonly existingEnvelope?: Record<string, unknown>;
  }
): Promise<{
  readonly trialResultPath: string;
  readonly expectedEnvelope: Record<string, unknown>;
  readonly handoff: ReturnType<typeof officialGraderHandoffFixture>;
}> {
  await writeJobConfig(trial);
  await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
    finished_at: "2026-07-23T18:00:00.000Z",
    n_total_trials: 1
  }), "utf8");

  const trialName = "task-a__attempt-0";
  const trialDir = path.join(trial.expectedRunDir, trialName);
  const agentDir = path.join(trialDir, "agent");
  await mkdir(agentDir, { recursive: true });
  if (trial.manifest.datasetPath === undefined) {
    throw new Error("Official-grader fixture requires a local dataset path.");
  }
  const releaseTask = await createTerminalBenchReleaseTaskBinding({
    datasetPath: trial.manifest.datasetPath,
    datasetVersion: trial.manifest.datasetVersion ?? "",
    taskId: trial.taskId
  });
  const handoff = officialGraderHandoffFixture(
    trial.taskId,
    trialName,
    releaseTask.taskBindingSha256
  );
  const expectedEnvelope = officialGraderEnvelopeFixture(handoff);
  const trialResultPath = path.join(trialDir, "result.json");
  await writeFile(trialResultPath, JSON.stringify({
    task_id: options.pathTaskId
      ? { path: path.join(trial.manifest.datasetPath!, trial.taskId) }
      : trial.taskId,
    ...(options.pathTaskId ? { task_name: `terminal-bench/${trial.taskId}` } : {}),
    trial_name: trialName,
    ...(options.omitIsResolved ? {} : { is_resolved: options.isResolved }),
    verifier_result: {
      rewards: { reward: options.reward },
      ...(options.existingEnvelope === undefined
        ? {}
        : {
            metadata: {
              omega_alpha_parity_official_grader: options.existingEnvelope
            }
          })
    }
  }), "utf8");
  const trialMetadata = await lstat(trialDir, { bigint: true });
  const issuance = createTerminalBenchHostAuthenticatedHandoffIssuance({
    handoff,
    hostTrial: {
      device: String(trialMetadata.dev),
      inode: String(trialMetadata.ino),
      ownerUid: process.getuid!()
    },
    issuedAtMs: 1_753_296_000_000,
    nonce: "a".repeat(64)
  });
  await writeFile(
    path.join(trialDir, TERMINAL_BENCH_HOST_HANDOFF_SIDECAR_NAME),
    `${JSON.stringify(issuance, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600, flag: "wx" }
  );
  await writeFile(path.join(agentDir, "omega-tb-result.json"), JSON.stringify({
    agent_official_grader_handoff_transport: {
      protocol: "omega-terminal-bench-host-handoff-transport/v1",
      authority: "host_trial_root_sidecar",
      status: "issued",
      issuanceId: issuance.issuanceId,
      contentSha256: issuance.contentSha256
    },
    parity_mode: parityMode()
  }), "utf8");
  const isolation = trial.manifest.verifierIsolation;
  if (isolation === undefined) {
    throw new Error("Official-grader fixture requires verifier isolation.");
  }
  const privateRoot = path.join(
    path.dirname(trial.expectedRunDir),
    ".omega-harbor-private-verifier"
  );
  const privateJobRoot = path.join(privateRoot, path.basename(trial.expectedRunDir));
  const privateTrialRoot = path.join(privateJobRoot, trialName);
  await mkdir(privateTrialRoot, { recursive: true, mode: 0o700 });
  await Promise.all([
    chmod(privateRoot, 0o700),
    chmod(privateJobRoot, 0o700),
    chmod(privateTrialRoot, 0o700)
  ]);
  const authorityBody = {
    protocol: isolation.authorityProtocol,
    createdAt: "2026-07-23T18:00:00.000Z",
    isolationProtocol: isolation.protocol,
    isolationPolicyId: isolation.isolationPolicyId,
    requiredHarborVersion: isolation.requiredHarborVersion,
    helperImage: isolation.helperImage,
    helperImageDigest: isolation.helperImageDigest,
    helperImageId: isolation.helperImageId,
    moduleSha256: isolation.moduleSha256,
    taskName: `terminal-bench/${trial.taskId}`,
    trialName,
    releaseTaskId: trial.taskId,
    releaseTaskBindingSha256: releaseTask.taskBindingSha256,
    targetContainerId: handoff.officialGrader.runtime.containerId,
    targetImageId: handoff.officialGrader.runtime.imageId,
    targetHostPid: 4242,
    testScript: "test.sh",
    testTreeSha256: "1".repeat(64),
    privateOutputArchiveSha256: "2".repeat(64),
    privateOutputTreeSha256: "3".repeat(64),
    rewards: { reward: options.reward },
    authorityLocation: "host-private-job-sibling",
    copiedToAgentMountedVerifierDir: false,
    sourceDatasetMutated: false,
    targetContainerRestarted: false
  };
  const authority = {
    ...authorityBody,
    id: `omega_harbor_authority_${
      createHash("sha256")
        .update(canonicalFixtureJson(authorityBody))
        .digest("hex")
        .slice(0, 20)
    }`
  };
  await writeFile(
    path.join(privateTrialRoot, "authority.json"),
    `${JSON.stringify(authority, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600, flag: "wx" }
  );
  return { trialResultPath, expectedEnvelope, handoff };
}

function officialGraderHandoffFixture(
  taskId: string,
  trialName: string,
  taskBindingSha256 = "f".repeat(64)
): Record<string, unknown> & {
  readonly handoffFingerprint: string;
  readonly release: {
    readonly taskId: string;
    readonly taskBindingSha256: string;
  };
  readonly officialGrader: {
    readonly runtime: {
      readonly trialName: string;
      readonly containerId: string;
      readonly imageId: string;
      readonly runtimeBindingSha256: string;
    };
  };
} {
  const runtimeWithoutBinding = {
    protocol: "omega-terminal-bench-official-harbor-runtime/v1",
    trialName,
    taskId,
    taskBindingSha256,
    containerId: "d".repeat(64),
    containerName: "omega-terminal-bench-main",
    imageId: `sha256:${"c".repeat(64)}`,
    composeProject: "omega-terminal-bench",
    composeService: "main",
    networkMode: "omega-terminal-bench-default",
    dockerExecutableSha256: "e".repeat(64)
  };
  const runtime = {
    ...runtimeWithoutBinding,
    runtimeBindingSha256: createHash("sha256").update([
      runtimeWithoutBinding.protocol,
      runtimeWithoutBinding.trialName,
      runtimeWithoutBinding.taskId,
      runtimeWithoutBinding.taskBindingSha256,
      runtimeWithoutBinding.containerId,
      runtimeWithoutBinding.containerName,
      runtimeWithoutBinding.imageId,
      runtimeWithoutBinding.composeProject,
      runtimeWithoutBinding.composeService,
      runtimeWithoutBinding.networkMode,
      runtimeWithoutBinding.dockerExecutableSha256
    ].join("\0"), "utf8").digest("hex")
  };
  const release = {
    protocol: "omega-alpha-parity-release-attempt/v1",
    target: "terminal-bench-v2",
    attemptId: "official-grader-release-attempt",
    taskId,
    taskBindingSha256
  };
  const composition = {
    protocol: "omega-alpha-runtime-composition-reference/v1",
    profileId: "alpha-parity-v1",
    compositionFingerprint: PARITY_FINGERPRINT,
    executedVerification: {
      isolationUnavailable: "block",
      verifierImplementationId: "omega-official-harbor-runtime"
    }
  };
  const run = {
    runId: "official-grader-code-worker-run",
    taskId,
    taskAttemptId: "official-grader-task-attempt",
    startedAtMs: 1_000,
    endedAtMs: 2_000,
    outcome: "completed"
  };
  const deferral = {
    status: "deferred_to_official_grader",
    authority: "terminal_bench_official_grader_exact_task_runtime/v1",
    executedVerificationStatus: "not-run",
    capability: "isolated_source_dependencies"
  };
  const officialGrader = {
    authority: "harbor_terminal_bench_official_grader",
    status: "pending",
    runtime
  };
  const body = {
    protocol: "omega-alpha-parity-official-grader-handoff/v1",
    release,
    composition,
    run,
    deferral,
    officialGrader
  };
  return {
    ...body,
    handoffFingerprint: sha256TerminalBenchAlphaParityArchive(body)
  };
}

function officialGraderEnvelopeFixture(
  handoff: ReturnType<typeof officialGraderHandoffFixture>
): Record<string, unknown> {
  return {
    protocol: "omega-alpha-parity-official-grader-result/v1",
    authority: "terminal_bench_official_grader_exact_task_runtime/v1",
    status: "passed",
    handoffFingerprint: handoff.handoffFingerprint,
    taskId: handoff.release.taskId,
    taskBindingSha256: handoff.release.taskBindingSha256,
    trialName: handoff.officialGrader.runtime.trialName,
    containerId: handoff.officialGrader.runtime.containerId,
    imageId: handoff.officialGrader.runtime.imageId,
    runtimeBindingSha256: handoff.officialGrader.runtime.runtimeBindingSha256
  };
}

function canonicalFixtureJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalFixtureJson).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalFixtureJson(record[key])}`
    ).join(",")}}`;
  }
  throw new TypeError("Fixture authority must contain canonical JSON values.");
}

async function readJsonRecord(filePath: string): Promise<Record<string, unknown>> {
  const value = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected a JSON object fixture: ${filePath}`);
  }
  return value as Record<string, unknown>;
}

async function writeSuccessfulJob(
  trial: ReturnType<typeof expandTerminalBenchOfficialCampaignTrial>
): Promise<void> {
  await writeJobConfig(trial);
  await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
    finished_at: "2026-07-16T00:02:00.000Z",
    n_total_trials: 1
  }), "utf8");
  const trialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
  await mkdir(trialDir);
  await writeFile(path.join(trialDir, "result.json"), JSON.stringify({
    task_id: trial.taskId,
    trial_name: "task-a__attempt-0",
    is_resolved: true,
    agent_parity: parityEvidence(),
    parity_mode: parityMode(),
    alpha_launch_manifest: alphaLaunchManifest()
  }), "utf8");
}

async function writeProviderTransportFailureJob(
  trial: ReturnType<typeof expandTerminalBenchOfficialCampaignTrial>
): Promise<void> {
  await writeJobConfig(trial);
  await writeFile(path.join(trial.expectedRunDir, "result.json"), JSON.stringify({
    finished_at: "2026-07-16T00:01:00.000Z",
    n_total_trials: 1
  }), "utf8");
  const trialDir = path.join(trial.expectedRunDir, "task-a__attempt-0");
  await mkdir(trialDir);
  await writeFile(path.join(trialDir, "result.json"), JSON.stringify({
    task_id: trial.taskId,
    trial_name: "task-a__attempt-0",
    exception_info: { exception_type: "RuntimeError" },
    agent_result: {
      metadata: {
        omega_bridge: {
          code_worker: {
            attempts: [{
              error: "fetch failed",
              failure: { causeCode: "ERR_HTTP2_INVALID_SESSION" }
            }]
          },
          bridge_progress: {
            stage: "bridge_failed",
            events: [
              { stage: "code_worker_process_transient_failure_exhausted", maxProcessRetries: 0 },
              { stage: "bridge_failed" }
            ]
          }
        }
      }
    }
  }), "utf8");
}

async function writeJobClaim(
  trial: ReturnType<typeof expandTerminalBenchOfficialCampaignTrial>,
  pid: number,
  overwrite = false
): Promise<void> {
  const claimPath = jobClaimPath(trial.expectedRunDir);
  await mkdir(path.dirname(claimPath), { recursive: true });
  const content = `${JSON.stringify({
    protocol: "omega-terminal-bench-harbor-job-claim/v1",
    trialId: trial.id,
    expectedRunDir: trial.expectedRunDir,
    pid,
    hostname: os.hostname(),
    token: `fixture-${pid}`,
    acquiredAt: "2026-07-16T00:00:00.000Z"
  })}\n`;
  if (overwrite) {
    await writeFile(claimPath, content, "utf8");
  } else {
    await writeFile(claimPath, content, { encoding: "utf8", flag: "wx" });
  }
}

function jobClaimPath(jobPath: string): string {
  return `${jobPath}.omega-campaign-claim`;
}

function archiveLineagePath(jobPath: string): string {
  return `${jobPath}.omega-archive-lineage.json`;
}

function archiveLineageFixture(
  trial: ReturnType<typeof expandTerminalBenchOfficialCampaignTrial>
): Record<string, unknown> {
  return {
    protocol: "omega-terminal-bench-harbor-archive-lineage/v1",
    trialId: trial.id,
    planId: trial.planId,
    expectedRunDir: trial.expectedRunDir,
    operation: "provider_transport_recovery",
    archivedRunDir: `${trial.expectedRunDir}.ungraded-provider-transport-fixture`,
    phase: "archive_planned",
    sourceEvidenceId: "source-evidence-id",
    previousEvidenceId: null,
    createdAt: "2026-07-16T00:00:00.000Z"
  };
}

function parityEvidence(): Record<string, unknown> {
  return {
    protocol: "omega-agent-parity-receipt/v1",
    sharedFingerprint: PARITY_FINGERPRINT,
    sharedIdentity: {
      organProfile: { profileId: "alpha-parity-v1" },
      executionMode: { bridge: "standard", relay: "single", replay: "none" }
    },
    declaredSurface: {
      surfaceName: "terminal-bench-official",
      promptHash: "b".repeat(64),
      toolInventoryHash: "c".repeat(64),
      sandboxId: "terminal-bench-sandbox/v1",
      approvalMode: "operator-approval",
      durabilityBackend: "omega-run-memory/v1",
      rsiEnabled: false
    }
  };
}

function alphaLaunchManifest(): Record<string, unknown> {
  return {
    protocol: "omega-terminal-bench-alpha-launch-manifest/v1",
    receipt_protocol: "omega-agent-parity-receipt/v1",
    shared_fingerprint: PARITY_FINGERPRINT,
    profile_id: "alpha-parity-v1",
    execution_mode: { bridge: "standard", relay: "single", replay: "none" },
    runtime: {
      bridge: "standard",
      official_run: true,
      alpha_parity: true,
      code_worker_alpha_parity: true
    },
    code_worker_attempts: 1,
    benchmark_side: {
      decomposition: false,
      adversarial_verification: false,
      proof_search: false,
      verification_retry: false,
      process_retry: false,
      replay: false,
      multi_model_relay: false
    }
  };
}

function parityMode(): Record<string, unknown> {
  return {
    enabled: true,
    profile_id: "alpha-parity-v1",
    attempt_count: 1,
    benchmark_side: {
      decomposition: false,
      adversarial_verification: false,
      proof_search: false,
      process_retry: false,
      replay: false,
      multi_model_relay: false
    }
  };
}

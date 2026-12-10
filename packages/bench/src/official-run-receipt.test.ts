import { describe, expect, it } from "vitest";
import type { TerminalBenchOfficialRunEvidence } from "./types.js";
import { createTerminalBenchOfficialRunManifest } from "./official-adapter.js";
import {
  createTerminalBenchOfficialRunExecutionReceipt,
  parseTerminalBenchOfficialRunExecutionReceiptArtifact
} from "./official-run-receipt.js";

describe("Terminal-Bench official run execution receipts", () => {
  it("records failed official runner attempts without storing environment values", () => {
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "tb",
      tbExecutable: "tb",
      agent: "oracle",
      dataset: "terminal-bench-core==0.1.1",
      outputPath: "runs",
      runId: "omega-failed-run",
      runnerEnv: ["SECRET_TOKEN=hidden"],
      agentEnv: ["AGENT_KEY=hidden-agent"],
      verifierEnv: ["VERIFIER_KEY=hidden-verifier"]
    });

    const receipt = createTerminalBenchOfficialRunExecutionReceipt({
      manifest,
      startedAt: "2026-06-04T00:00:00.000Z",
      endedAt: "2026-06-04T00:00:02.500Z",
      exitCode: 7,
      expectedRunDir: "runs/omega-failed-run",
      importAttempted: false
    });

    expect(receipt).toMatchObject({
      protocol: "omega-terminal-bench-official-run-execution-receipt/v0",
      status: "failed",
      exitCode: 7,
      durationMs: 2500,
      runnerEnvKeys: ["SECRET_TOKEN"],
      agentEnvKeys: ["AGENT_KEY"],
      verifierEnvKeys: ["VERIFIER_KEY"],
      integrity: {
        officialHarness: true,
        commandEnvRedacted: true,
        rawRunnerOutputCaptured: false,
        importAttempted: false,
        imported: false
      }
    });
    expect(JSON.stringify(receipt)).not.toContain("hidden");
    expect(JSON.stringify(receipt)).not.toContain("hidden-agent");
    expect(JSON.stringify(receipt)).not.toContain("hidden-verifier");
  });

  it("keeps the full ancestor chain across Harbor resumes and redacts provider values", () => {
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agent: "oracle",
      dataset: "terminal-bench@2.0",
      outputPath: "jobs",
      jobName: "omega-resume-run",
      runnerEnv: ["OPENAI_API_KEY=provider-runner-secret"],
      agentEnv: ["ANTHROPIC_API_KEY=provider-agent-secret"],
      agentKwargs: ["provider_token=provider-kwarg-secret"],
      extraArgs: ["--api-key=provider-inline-secret"]
    });
    const expectedRunDir = "jobs/omega-resume-run";
    const original = createTerminalBenchOfficialRunExecutionReceipt({
      manifest,
      startedAt: "2026-07-16T00:00:00.000Z",
      endedAt: "2026-07-16T00:00:01.000Z",
      exitCode: 7,
      expectedRunDir
    });
    const resumed = createTerminalBenchOfficialRunExecutionReceipt({
      manifest,
      command: ["harbor", "job", "resume", "--job-path", expectedRunDir],
      previousReceipt: original,
      startedAt: "2026-07-16T00:01:00.000Z",
      endedAt: "2026-07-16T00:01:02.000Z",
      exitCode: 0,
      expectedRunDir
    });
    const resumedAgain = createTerminalBenchOfficialRunExecutionReceipt({
      manifest,
      command: ["harbor", "job", "resume", "--job-path", expectedRunDir],
      previousReceipt: resumed,
      startedAt: "2026-07-16T00:02:00.000Z",
      endedAt: "2026-07-16T00:02:03.000Z",
      exitCode: 0,
      expectedRunDir
    });

    expect(resumedAgain.lineage).toEqual({
      rootReceiptId: original.id,
      parentReceiptId: resumed.id,
      ancestorReceiptIds: [original.id, resumed.id],
      resumeDepth: 2
    });
    expect(resumedAgain.command).toEqual(["harbor", "job", "resume", "--job-path", expectedRunDir]);
    expect(parseTerminalBenchOfficialRunExecutionReceiptArtifact(resumedAgain)).toEqual(resumedAgain);
    expect(() => parseTerminalBenchOfficialRunExecutionReceiptArtifact({
      protocol: resumedAgain.protocol,
      id: resumedAgain.id,
      manifestId: resumedAgain.manifestId,
      status: resumedAgain.status,
      exitCode: resumedAgain.exitCode,
      command: resumedAgain.command,
      displayCommand: resumedAgain.displayCommand,
      integrity: resumedAgain.integrity
    })).toThrow(/malformed/i);
    expect(JSON.stringify(original)).not.toContain("provider-runner-secret");
    expect(JSON.stringify(original)).not.toContain("provider-agent-secret");
    expect(JSON.stringify(original)).not.toContain("provider-kwarg-secret");
    expect(JSON.stringify(original)).not.toContain("provider-inline-secret");

    const otherManifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agent: "oracle",
      dataset: "terminal-bench@2.0",
      outputPath: "jobs",
      jobName: "different-run"
    });
    expect(() => createTerminalBenchOfficialRunExecutionReceipt({
      manifest: otherManifest,
      previousReceipt: resumedAgain,
      startedAt: "2026-07-16T00:03:00.000Z",
      endedAt: "2026-07-16T00:03:01.000Z",
      exitCode: 0,
      expectedRunDir: "jobs/different-run"
    })).toThrow(/does not match.*manifestId/i);
  });

  it("records completed execution separately from a Harbor timeout without a grader result", () => {
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agent: "oracle",
      dataset: "terminal-bench@2.0",
      taskIds: ["short-task"],
      nAttempts: 1
    });
    const evidence = {
      id: "tb_official_evidence_timeout",
      summary: {
        failureModeCounts: { AgentTimeoutError: 1 }
      },
      trials: [{
        taskId: "short-task",
        trialName: "short-task__trial",
        isResolved: null,
        failureMode: "AgentTimeoutError",
        bridgeProgress: { attemptTimeouts: 1 }
      }]
    } as unknown as TerminalBenchOfficialRunEvidence;

    const receipt = createTerminalBenchOfficialRunExecutionReceipt({
      manifest,
      startedAt: "2026-07-16T00:00:00.000Z",
      endedAt: "2026-07-16T00:15:00.000Z",
      exitCode: 0,
      importAttempted: true,
      evidence
    });

    expect(receipt.status).toBe("succeeded");
    expect(receipt.exitCode).toBe(0);
    expect(receipt.metadata).toMatchObject({
      execution: { status: "completed" },
      grading: { status: "timeout_failure" }
    });
    expect(parseTerminalBenchOfficialRunExecutionReceiptArtifact(receipt)).toEqual(receipt);
  });

  it("does not turn a completed runner into a grader pass when the official reward is zero", () => {
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agent: "oracle",
      dataset: "terminal-bench@2.0",
      taskIds: ["short-task"],
      nAttempts: 1
    });
    const evidence = {
      id: "tb_official_evidence_reward_zero",
      summary: { failureModeCounts: { reward_0: 1 } },
      trials: [{
        taskId: "short-task",
        trialName: "short-task__trial",
        isResolved: false,
        failureMode: "reward_0"
      }]
    } as unknown as TerminalBenchOfficialRunEvidence;

    const receipt = createTerminalBenchOfficialRunExecutionReceipt({
      manifest,
      startedAt: "2026-07-16T00:00:00.000Z",
      endedAt: "2026-07-16T00:00:03.000Z",
      exitCode: 0,
      importAttempted: true,
      evidence
    });

    expect(receipt.status).toBe("succeeded");
    expect(receipt.metadata).toMatchObject({
      execution: { status: "completed" },
      grading: { status: "failed" }
    });
  });

  it("records strict parity evidence as grading integrity without promoting it to a grader pass", () => {
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agent: "omega",
      model: "test-model",
      dataset: "terminal-bench@2.0",
      agentKwargs: ["omega_agent_parity=1"]
    });
    const evidence = {
      id: "tb_official_evidence_parity_failed",
      summary: { agentParityStatus: "failed", failureModeCounts: {} },
      trials: [{ taskId: "parity-task", trialName: "parity-trial", isResolved: true, failureMode: "none" }]
    } as unknown as TerminalBenchOfficialRunEvidence;

    const receipt = createTerminalBenchOfficialRunExecutionReceipt({
      manifest,
      startedAt: "2026-07-16T00:00:00.000Z",
      endedAt: "2026-07-16T00:00:03.000Z",
      exitCode: 0,
      importAttempted: true,
      evidence
    });

    expect(receipt.status).toBe("succeeded");
    expect(receipt.integrity.agentParity).toEqual({ required: true, status: "failed" });
    expect(receipt.metadata).toMatchObject({
      grading: { status: "failed", agentParityStatus: "failed" }
    });
  });
});

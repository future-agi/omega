import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTerminalBenchOfficialRunManifest } from "./official-adapter.js";
import { runTerminalBenchOfficialCampaignCommand } from "./official-campaign-command.js";
import { createTerminalBenchOfficialCampaignExactParityProof } from "./official-campaign-plan.js";
import * as benchPublicApi from "./index.js";

const PARITY_FINGERPRINT = "a".repeat(64);

describe("official campaign command", () => {
  it("materializes a gated stage plan and defaults run to no-spend dry-run", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-command-"));
    try {
      const manifestPath = path.join(root, "manifest.json");
      const proofPath = path.join(root, "parity-proof.json");
      const planPath = path.join(root, "campaign-plan.json");
      const statePath = path.join(root, "campaign-state.json");
      const manifest = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: await smallLauncher(root),
        agent: "omega",
        model: "openai/test",
        dataset: "terminal-bench@2.0",
        outputPath: path.join(root, "jobs"),
        taskIds: ["task-a"],
        agentKwargs: ["omega_agent_parity=1"]
      });
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
      await writeFile(
        proofPath,
        JSON.stringify(createTerminalBenchOfficialCampaignExactParityProof(parityProof(), "fixture", manifest)),
        "utf8"
      );

      const stdout: string[] = [];
      const stderr: string[] = [];
      const planExit = await runTerminalBenchOfficialCampaignCommand([
        "plan",
        "--stage", "1",
        "--campaign-id", "command-safe",
        "--manifest", manifestPath,
        "--parity-proof", proofPath,
        "--concurrency", "1",
        "--out", planPath,
        "--json"
      ], {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text)
      });
      expect(planExit).toBe(0);
      expect(stderr).toEqual([]);
      const plan = JSON.parse(await readFile(planPath, "utf8")) as { scaleStage?: number; totalTrials?: number };
      expect(plan).toMatchObject({ scaleStage: 1, totalTrials: 1 });

      let executorRequested = false;
      const runExit = await runTerminalBenchOfficialCampaignCommand([
        "run",
        "--plan", planPath,
        "--parity-proof", proofPath,
        "--json"
      ], {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
        createHarborExecutor: () => {
          executorRequested = true;
          throw new Error("dry-run must not create a Harbor executor");
        }
      });
      expect(runExit).toBe(0);
      expect(executorRequested).toBe(false);
      const dryRunOutput = JSON.parse(stdout.at(-1)!) as { summary?: { dryRunTrials?: number; launchedThisRun?: number } };
      expect(dryRunOutput.summary).toMatchObject({ dryRunTrials: 1, launchedThisRun: 0 });
      await expect(access(statePath)).rejects.toMatchObject({ code: "ENOENT" });

      let rejectedExecutorRequested = false;
      const oauthBoundaryExit = await runTerminalBenchOfficialCampaignCommand([
        "run",
        "--plan", planPath,
        "--parity-proof", proofPath,
        "--execute",
        "--state", statePath,
        "--receipt-out", path.join(root, "receipt.json")
      ], {
        stderr: (text) => stderr.push(text),
        createHarborExecutor: () => {
          rejectedExecutorRequested = true;
          throw new Error("OAuth boundary must reject before executor creation");
        }
      });
      expect(oauthBoundaryExit).toBe(1);
      expect(rejectedExecutorRequested).toBe(false);
      expect(stderr.at(-1)).toContain("--omega-codex-oauth");

    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not expose an OAuth execution authority factory from the bench package", () => {
    expect(benchPublicApi).not.toHaveProperty(
      "createTerminalBenchOfficialCampaignOpenAiOAuthExecutionCapability"
    );
  });

  it.each([
    {
      label: "unknown plan flag",
      args: ["plan", "--unknown"],
      expected: "Unknown flag for plan: --unknown"
    },
    {
      label: "duplicate run flag",
      args: ["run", "--plan", "one.json", "--plan", "two.json"],
      expected: "Duplicate flag for run: --plan"
    },
    {
      label: "standalone runtime fingerprint override",
      args: ["run", "--runtime-parity-fingerprint", PARITY_FINGERPRINT],
      expected: "Unknown flag for run: --runtime-parity-fingerprint"
    },
    {
      label: "execution environment file override",
      args: ["run", "--env-file", "override.env"],
      expected: "Unknown flag for run: --env-file"
    },
    {
      label: "duplicate unlock flag",
      args: ["unlock", "--force", "--force"],
      expected: "Duplicate flag for unlock: --force"
    }
  ])("rejects $label before command side effects", async ({ args, expected }) => {
    const stderr: string[] = [];
    const exitCode = await runTerminalBenchOfficialCampaignCommand(args, {
      stderr: (text) => stderr.push(text)
    });

    expect(exitCode).toBe(1);
    expect(stderr.join("")).toContain(expected);
  });

  it("refuses a promotion plan without the prior official receipt", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-promotion-"));
    try {
      const manifestPath = path.join(root, "manifest.json");
      const proofPath = path.join(root, "parity-proof.json");
      const manifest = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: await smallLauncher(root),
        agent: "omega",
        model: "openai/test",
        dataset: "terminal-bench@2.0",
        outputPath: path.join(root, "jobs"),
        taskIds: ["task-a"],
        agentKwargs: ["omega_agent_parity=1"]
      });
      await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
      await writeFile(
        proofPath,
        JSON.stringify(createTerminalBenchOfficialCampaignExactParityProof(parityProof(), "fixture", manifest)),
        "utf8"
      );
      const stderr: string[] = [];
      const exitCode = await runTerminalBenchOfficialCampaignCommand([
        "plan",
        "--stage", "10",
        "--campaign-id", "blocked",
        "--manifest", manifestPath,
        "--parity-proof", proofPath,
        "--concurrency", "1",
        "--out", path.join(root, "unused.json")
      ], {
        stderr: (text) => stderr.push(text)
      });
      expect(exitCode).toBe(1);
      expect(stderr.join(" ")).toMatch(/requires the completed 1-trial receipt/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an exact-parity proof bound to a different manifest", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-campaign-proof-binding-"));
    try {
      const manifestA = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: await smallLauncher(root),
        agent: "omega",
        model: "openai/test",
        dataset: "terminal-bench@2.0",
        outputPath: path.join(root, "jobs-a"),
        taskIds: ["task-a"],
        agentKwargs: ["omega_agent_parity=1"]
      });
      const manifestB = createTerminalBenchOfficialRunManifest({
        runner: "harbor",
        harborExecutable: await smallLauncher(root),
        agent: "omega",
        model: "openai/test",
        dataset: "terminal-bench@2.0",
        outputPath: path.join(root, "jobs-b"),
        taskIds: ["task-a"],
        agentKwargs: ["omega_agent_parity=1"],
        runnerEnv: ["OMEGA_TB_ROUTE=isolated"]
      });
      const manifestPath = path.join(root, "manifest-b.json");
      const proofPath = path.join(root, "proof-bound-to-a.json");
      await writeFile(manifestPath, JSON.stringify(manifestB), "utf8");
      const planArgs = [
        "plan",
        "--stage", "1",
        "--campaign-id", "proof-binding",
        "--manifest", manifestPath,
        "--parity-proof", proofPath,
        "--concurrency", "1",
        "--out", path.join(root, "unused-plan.json")
      ];
      await writeFile(proofPath, JSON.stringify(parityProof()), "utf8");
      const unboundStderr: string[] = [];
      const unboundExitCode = await runTerminalBenchOfficialCampaignCommand(planArgs, {
        stderr: (text) => unboundStderr.push(text)
      });
      expect(unboundExitCode).toBe(1);
      expect(unboundStderr.join("")).toContain("cryptographically bound");
      await writeFile(
        proofPath,
        JSON.stringify(createTerminalBenchOfficialCampaignExactParityProof(parityProof(), "fixture", manifestA)),
        "utf8"
      );

      const stderr: string[] = [];
      const exitCode = await runTerminalBenchOfficialCampaignCommand(planArgs, {
        stderr: (text) => stderr.push(text)
      });

      expect(exitCode).toBe(1);
      expect(stderr.join("")).toContain("manifest binding does not match");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("documents the receipt gate for every promoted stage", async () => {
    const stdout: string[] = [];
    const exitCode = await runTerminalBenchOfficialCampaignCommand(["help"], {
      stdout: (text) => stdout.push(text)
    });

    expect(exitCode).toBe(0);
    expect(stdout.join("")).toContain(
      "Stages 10, 100, 1000, and 10000 require a fully resolved, exact-parity official receipt"
    );
    expect(stdout.join("")).toContain("--resume-dead-owner");
    expect(stdout.join("")).not.toContain("--runtime-parity-fingerprint");
    expect(stdout.join("")).toContain("trusted embedding-provided installed runtime fingerprint");
  });
});

function parityProof(): Record<string, unknown> {
  return {
    receiptProtocol: "omega-agent-parity-receipt/v1",
    profileId: "alpha-parity-v1",
    sharedFingerprint: PARITY_FINGERPRINT,
    backend: "openai",
    provider: "openai",
    providerId: "openai/test",
    model: "openai/test",
    openAiOAuthUsed: true,
    standardBridge: true,
    singleRelay: true,
    replayDisabled: true,
    rsiEnabled: false,
    unboundedRuntime: true,
    runtimeCapsApplied: false,
    successfulControllerRuns: 1,
    benchmarkSideExtras: 0
  };
}

// Stands in for Harbor, which these tests never launch. Every launch-identity check reads and hashes the launcher's
// bytes, several times per command, so passing the node binary here meant hashing the whole node executable each time.
async function smallLauncher(root: string): Promise<string> {
  const launcher = path.join(root, "harbor");
  await writeFile(launcher, "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });
  return launcher;
}

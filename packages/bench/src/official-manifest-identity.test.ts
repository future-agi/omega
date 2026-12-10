import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertTerminalBenchOfficialLaunchIdentityBeforeLaunch,
  createTerminalBenchOfficialRunManifest
} from "./official-adapter.js";
import {
  createTerminalBenchOfficialCampaignPlan,
  createTerminalBenchOfficialCampaignExactParityProof,
  expandTerminalBenchOfficialCampaignTrial,
  parseTerminalBenchOfficialCampaignExactParityProofArtifact,
  parseTerminalBenchOfficialCampaignPlan
} from "./official-campaign-plan.js";
import { createTerminalBenchOfficialRunExecutionReceipt } from "./official-run-receipt.js";

describe("Terminal-Bench official manifest identity", () => {
  it("binds runner environment names and values into manifest, plan, and trial identities", () => {
    const firstManifest = campaignManifest([
      "PYTHONPATH=/repo/examples/terminal-bench",
      "OMEGA_RUNTIME_MODE=strict"
    ]);
    const changedValueManifest = campaignManifest([
      "PYTHONPATH=/repo/other-agent",
      "OMEGA_RUNTIME_MODE=strict"
    ]);
    const changedNameManifest = campaignManifest([
      "OMEGA_PYTHONPATH=/repo/examples/terminal-bench",
      "OMEGA_RUNTIME_MODE=strict"
    ]);

    expect(changedValueManifest.command).toEqual(firstManifest.command);
    expect(changedNameManifest.command).toEqual(firstManifest.command);
    expect(changedValueManifest.id).not.toBe(firstManifest.id);
    expect(changedNameManifest.id).not.toBe(firstManifest.id);

    const firstPlan = campaignPlan(firstManifest);
    const changedValuePlan = campaignPlan(changedValueManifest);
    expect(changedValuePlan.id).not.toBe(firstPlan.id);
    expect(changedValuePlan.trials[0]?.manifestId).not.toBe(firstPlan.trials[0]?.manifestId);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-20T00:00:02.000Z"));
    try {
      expect(executionReceipt(changedValueManifest).id).not.toBe(executionReceipt(firstManifest).id);
    } finally {
      vi.useRealTimers();
    }

    const expanded = expandTerminalBenchOfficialCampaignTrial(firstPlan, firstPlan.trials[0]!);
    expect(expanded.manifest.runnerEnv).toEqual(firstManifest.runnerEnv);
    expect(expanded.manifest.id).toBe(firstPlan.trials[0]?.manifestId);
  });

  it("rejects runner environment mutation after a campaign plan is created", () => {
    const plan = campaignPlan(campaignManifest(["PYTHONPATH=/repo/examples/terminal-bench"]));
    const mutated = structuredClone(plan);
    (mutated.baseManifest.runnerEnv as string[])[0] = "PYTHONPATH=/repo/mutated-agent";

    expect(() => parseTerminalBenchOfficialCampaignPlan(mutated)).toThrow(
      /manifest id does not match its command and runnerEnv fingerprint/i
    );
    expect(() => expandTerminalBenchOfficialCampaignTrial(mutated, mutated.trials[0]!)).toThrow(
      /manifest drift/i
    );
  });

  it("prevents PATH drift from reusing an exact-parity proof", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-manifest-path-drift-"));
    try {
      const cwd = path.join(root, "cwd");
      const firstBin = path.join(root, "bin-a");
      const secondBin = path.join(root, "bin-b");
      await Promise.all([
        writeExecutable(path.join(firstBin, "harbor")),
        writeExecutable(path.join(secondBin, "harbor")),
        mkdir(cwd, { recursive: true })
      ]);
      const manifest = campaignManifest([], "harbor", "jobs/path-drift");
      const proof = createTerminalBenchOfficialCampaignExactParityProof(
        parityProof(),
        "PATH A",
        manifest,
        { cwd, executableSearchPath: firstBin }
      );

      expect(() => parseTerminalBenchOfficialCampaignExactParityProofArtifact(
        proof,
        "PATH B",
        manifest,
        { cwd, executableSearchPath: secondBin }
      )).toThrow(/manifest binding does not match/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("canonicalizes relative output paths before proof binding and recovery expansion", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-manifest-cwd-drift-"));
    try {
      const firstCwd = path.join(root, "cwd-a");
      const secondCwd = path.join(root, "cwd-b");
      await Promise.all([mkdir(firstCwd), mkdir(secondCwd)]);
      const manifest = campaignManifest([], process.execPath, "jobs/cwd-drift");
      const proof = createTerminalBenchOfficialCampaignExactParityProof(
        parityProof(),
        "cwd A",
        manifest,
        { cwd: firstCwd }
      );
      const plan = createTerminalBenchOfficialCampaignPlan({
        campaignId: "cwd-drift",
        manifest,
        totalTrials: 1,
        concurrency: 1,
        expectedAgentParityFingerprint: proof.sharedFingerprint,
        scaleStage: 1,
        exactParityProofId: proof.id,
        launchIdentity: { cwd: firstCwd },
        now: "2026-07-20T00:00:00.000Z"
      });
      const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);

      expect(path.isAbsolute(plan.baseManifest.executable)).toBe(true);
      expect(plan.baseManifest.command[0]).toBe(plan.baseManifest.executable);
      expect(plan.outputPath).toBe(path.join(plan.baseManifest.launchCwd!, "jobs/cwd-drift"));
      expect(trial.expectedRunDir).toBe(path.join(plan.outputPath, trial.jobName));
      expect(path.isAbsolute(trial.manifest.outputPath!)).toBe(true);
      expect(() => parseTerminalBenchOfficialCampaignExactParityProofArtifact(
        proof,
        "cwd B",
        manifest,
        { cwd: secondCwd }
      )).toThrow(/manifest binding does not match/i);

      const driftedTrial = { ...plan.trials[0]!, expectedRunDir: path.join(secondCwd, "reused") };
      expect(() => expandTerminalBenchOfficialCampaignTrial(plan, driftedTrial)).toThrow(/does not belong|drift/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a persisted campaign plan that lacks bound cwd or launcher bytes", () => {
    const plan = campaignPlan(campaignManifest());
    const legacy = structuredClone(plan) as Record<string, unknown>;
    const legacyManifest = legacy.baseManifest as Record<string, unknown>;
    delete legacyManifest.launchCwd;
    delete legacyManifest.launcherExecutableSha256;

    expect(() => parseTerminalBenchOfficialCampaignPlan(legacy)).toThrow(/invalid base manifest/i);

    const proof = createTerminalBenchOfficialCampaignExactParityProof(
      parityProof(),
      "legacy proof",
      plan.baseManifest
    );
    const legacyProof = structuredClone(proof) as {
      manifestBinding?: Record<string, unknown>;
    };
    delete legacyProof.manifestBinding?.launchIdentityFingerprint;
    expect(() => parseTerminalBenchOfficialCampaignExactParityProofArtifact(
      legacyProof,
      "legacy proof",
      plan.baseManifest
    )).toThrow(/manifest binding does not match/i);
  });

  it("fails closed when the resolved launcher executable is replaced before launch", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-manifest-executable-replacement-"));
    try {
      const cwd = path.join(root, "cwd");
      const executable = path.join(root, "bin", "harbor");
      await Promise.all([
        mkdir(cwd, { recursive: true }),
        writeExecutable(executable)
      ]);
      const plan = createTerminalBenchOfficialCampaignPlan({
        campaignId: "executable-replacement",
        manifest: campaignManifest([], executable),
        totalTrials: 1,
        concurrency: 1,
        launchIdentity: { cwd },
        now: "2026-07-20T00:00:00.000Z"
      });
      const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);

      assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(trial.manifest, { cwd: plan.baseManifest.launchCwd });
      await writeFile(executable, "#!/bin/sh\necho replaced\n", "utf8");
      await chmod(executable, 0o755);

      expect(() => assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(
        trial.manifest,
        { cwd: plan.baseManifest.launchCwd }
      )).toThrow(/SHA-256 digest mismatch/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects cwd drift before a relative PYTHONPATH loader can select different code", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-manifest-relative-loader-cwd-"));
    try {
      const firstCwd = path.join(root, "cwd-a");
      const secondCwd = path.join(root, "cwd-b");
      const executable = path.join(root, "bin", "harbor");
      await Promise.all([
        mkdir(path.join(firstCwd, "agent"), { recursive: true }),
        mkdir(path.join(secondCwd, "agent"), { recursive: true }),
        writeExecutable(executable)
      ]);
      const plan = createTerminalBenchOfficialCampaignPlan({
        campaignId: "relative-loader-cwd",
        manifest: campaignManifest(["PYTHONPATH=./agent"], executable),
        totalTrials: 1,
        concurrency: 1,
        launchIdentity: { cwd: firstCwd },
        now: "2026-07-20T00:00:00.000Z"
      });
      const trial = expandTerminalBenchOfficialCampaignTrial(plan, plan.trials[0]!);

      expect(trial.manifest.launchCwd).toBe(plan.baseManifest.launchCwd);
      expect(trial.manifest.runnerEnv?.some(
        (entry) =>
          entry === "PYTHONPATH=./agent" ||
          entry.startsWith(`PYTHONPATH=./agent${path.delimiter}`)
      )).toBe(true);
      assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(trial.manifest, { cwd: plan.baseManifest.launchCwd });
      expect(() => assertTerminalBenchOfficialLaunchIdentityBeforeLaunch(
        trial.manifest,
        { cwd: secondCwd }
      )).toThrow(/cwd drift/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function campaignManifest(
  runnerEnv: readonly string[],
  harborExecutable = process.execPath,
  outputPath = "jobs/manifest-identity"
) {
  return createTerminalBenchOfficialRunManifest({
    runner: "harbor",
    harborExecutable,
    agent: "omega",
    model: "openai/test",
    dataset: "terminal-bench@2.0",
    outputPath,
    taskIds: ["task-a"],
    nConcurrent: 1,
    nAttempts: 1,
    agentKwargs: ["omega_agent_parity=1"],
    runnerEnv
  });
}

async function writeExecutable(filePath: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(filePath, 0o755);
}

function parityProof() {
  return {
    receiptProtocol: "omega-agent-parity-receipt/v1",
    profileId: "alpha-parity-v1",
    sharedFingerprint: "a".repeat(64),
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

function campaignPlan(manifest: ReturnType<typeof campaignManifest>) {
  return createTerminalBenchOfficialCampaignPlan({
    campaignId: "manifest-identity",
    manifest,
    totalTrials: 1,
    concurrency: 1,
    now: "2026-07-20T00:00:00.000Z"
  });
}

function executionReceipt(manifest: ReturnType<typeof campaignManifest>) {
  return createTerminalBenchOfficialRunExecutionReceipt({
    manifest,
    startedAt: "2026-07-20T00:00:00.000Z",
    endedAt: "2026-07-20T00:00:01.000Z",
    exitCode: 0,
    expectedRunDir: "jobs/manifest-identity"
  });
}

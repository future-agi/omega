import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256TerminalBenchAlphaParityArchive } from "./alpha-parity-receipt-archive.js";
import {
  createTerminalBenchHostAuthenticatedHandoffIssuance,
  readOptionalTerminalBenchHostAuthenticatedHandoff,
  TERMINAL_BENCH_HOST_HANDOFF_SIDECAR_NAME
} from "./host-authenticated-official-grader-handoff.js";

const TASK_ID = "task-a";
const TASK_BINDING = "f".repeat(64);
const TRIAL_NAME = "task-a__attempt-0";

describe("host-authenticated official-grader handoff", () => {
  it("accepts a content-addressed 0600 sidecar bound to the physical trial directory", async () => {
    const fixture = await hostIssuanceFixture();
    try {
      const accepted = await readOptionalTerminalBenchHostAuthenticatedHandoff({
        trialDir: fixture.trialDir,
        expectedTrialName: TRIAL_NAME,
        expectedReleaseTask: {
          taskId: TASK_ID,
          taskBindingSha256: TASK_BINDING
        }
      });

      expect(accepted?.issuance.issuanceId).toBe(fixture.issuance.issuanceId);
      expect(accepted?.archive.run.runId).toBe("code-worker-run");
      expect(accepted?.archive.officialGrader.runtime.containerId).toBe("d".repeat(64));
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects mutation after host issuance", async () => {
    const fixture = await hostIssuanceFixture();
    try {
      const raw = JSON.parse(await readFile(fixture.sidecarPath, "utf8")) as Record<string, any>;
      raw.body.handoff.run.runId = "mutated-code-worker-run";
      await writeFile(fixture.sidecarPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
      await chmod(fixture.sidecarPath, 0o600);

      await expect(readOptionalTerminalBenchHostAuthenticatedHandoff({
        trialDir: fixture.trialDir,
        expectedTrialName: TRIAL_NAME,
        expectedReleaseTask: {
          taskId: TASK_ID,
          taskBindingSha256: TASK_BINDING
        }
      })).rejects.toThrow(/issuance is invalid|content/i);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects a recomputed wrapper around a mutated process handoff", async () => {
    const fixture = await hostIssuanceFixture();
    try {
      const raw = JSON.parse(await readFile(fixture.sidecarPath, "utf8")) as Record<string, any>;
      raw.body.handoff.run.runId = "mutated-code-worker-run";
      raw.body.expected.codeWorkerRun.runId = "mutated-code-worker-run";
      raw.body.handoffSha256 = sha256CanonicalJson(raw.body.handoff);
      raw.contentSha256 = sha256CanonicalJson(raw.body);
      raw.issuanceId = `tb_host_handoff_${raw.contentSha256}`;
      await writeFile(fixture.sidecarPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
      await chmod(fixture.sidecarPath, 0o600);

      await expect(readOptionalTerminalBenchHostAuthenticatedHandoff({
        trialDir: fixture.trialDir,
        expectedTrialName: TRIAL_NAME,
        expectedReleaseTask: {
          taskId: TASK_ID,
          taskBindingSha256: TASK_BINDING
        }
      })).rejects.toThrow(/handoff fingerprint|run identity|invalid/i);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects a recomputed sidecar with another expected code-worker run", async () => {
    const fixture = await hostIssuanceFixture();
    try {
      const raw = JSON.parse(await readFile(fixture.sidecarPath, "utf8")) as Record<string, any>;
      raw.body.expected.codeWorkerRun.runId = "another-code-worker-run";
      raw.contentSha256 = sha256CanonicalJson(raw.body);
      raw.issuanceId = `tb_host_handoff_${raw.contentSha256}`;
      await writeFile(fixture.sidecarPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
      await chmod(fixture.sidecarPath, 0o600);

      await expect(readOptionalTerminalBenchHostAuthenticatedHandoff({
        trialDir: fixture.trialDir,
        expectedTrialName: TRIAL_NAME,
        expectedReleaseTask: {
          taskId: TASK_ID,
          taskBindingSha256: TASK_BINDING
        }
      })).rejects.toThrow(/run identity|run is invalid/i);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects replay into a different physical trial directory", async () => {
    const fixture = await hostIssuanceFixture();
    try {
      const replayTrial = path.join(fixture.root, "replay", TRIAL_NAME);
      await mkdir(replayTrial, { recursive: true, mode: 0o700 });
      const replaySidecar = path.join(replayTrial, TERMINAL_BENCH_HOST_HANDOFF_SIDECAR_NAME);
      await writeFile(replaySidecar, await readFile(fixture.sidecarPath));
      await chmod(replaySidecar, 0o600);

      await expect(readOptionalTerminalBenchHostAuthenticatedHandoff({
        trialDir: replayTrial,
        expectedTrialName: TRIAL_NAME,
        expectedReleaseTask: {
          taskId: TASK_ID,
          taskBindingSha256: TASK_BINDING
        }
      })).rejects.toThrow(/replayed into another trial directory/i);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects sidecars that are not parent-owned 0600 single-link files", async () => {
    const fixture = await hostIssuanceFixture();
    try {
      await chmod(fixture.sidecarPath, 0o644);
      await expect(readOptionalTerminalBenchHostAuthenticatedHandoff({
        trialDir: fixture.trialDir,
        expectedTrialName: TRIAL_NAME,
        expectedReleaseTask: {
          taskId: TASK_ID,
          taskBindingSha256: TASK_BINDING
        }
      })).rejects.toThrow(/0600 single-link/i);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});

async function hostIssuanceFixture(): Promise<{
  readonly root: string;
  readonly trialDir: string;
  readonly sidecarPath: string;
  readonly issuance: ReturnType<typeof createTerminalBenchHostAuthenticatedHandoffIssuance>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-host-handoff-"));
  const trialDir = path.join(root, TRIAL_NAME);
  await mkdir(trialDir, { mode: 0o700 });
  const metadata = await lstat(trialDir, { bigint: true });
  const issuance = createTerminalBenchHostAuthenticatedHandoffIssuance({
    handoff: officialGraderHandoffFixture(),
    hostTrial: {
      device: String(metadata.dev),
      inode: String(metadata.ino),
      ownerUid: process.getuid!()
    },
    issuedAtMs: 1_753_296_000_000,
    nonce: "a".repeat(64)
  });
  const sidecarPath = path.join(trialDir, TERMINAL_BENCH_HOST_HANDOFF_SIDECAR_NAME);
  await writeFile(sidecarPath, `${JSON.stringify(issuance, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx"
  });
  await chmod(sidecarPath, 0o600);
  return { root, trialDir, sidecarPath, issuance };
}

function officialGraderHandoffFixture(): Record<string, unknown> {
  const runtimeWithoutBinding = {
    protocol: "omega-terminal-bench-official-harbor-runtime/v1",
    trialName: TRIAL_NAME,
    taskId: TASK_ID,
    taskBindingSha256: TASK_BINDING,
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
  const body = {
    protocol: "omega-alpha-parity-official-grader-handoff/v1",
    release: {
      protocol: "omega-alpha-parity-release-attempt/v1",
      target: "terminal-bench-v2",
      attemptId: "release-attempt",
      taskId: TASK_ID,
      taskBindingSha256: TASK_BINDING
    },
    composition: {
      protocol: "omega-alpha-runtime-composition-reference/v1",
      profileId: "alpha-parity-v1",
      compositionFingerprint: "b".repeat(64),
      executedVerification: {
        isolationUnavailable: "block",
        verifierImplementationId: "omega-official-harbor-runtime"
      }
    },
    run: {
      runId: "code-worker-run",
      taskId: TASK_ID,
      taskAttemptId: "task-attempt",
      startedAtMs: 1_000,
      endedAtMs: 2_000,
      outcome: "completed"
    },
    deferral: {
      status: "deferred_to_official_grader",
      authority: "terminal_bench_official_grader_exact_task_runtime/v1",
      executedVerificationStatus: "not-run",
      capability: "isolated_source_dependencies"
    },
    officialGrader: {
      authority: "harbor_terminal_bench_official_grader",
      status: "pending",
      runtime
    }
  };
  return {
    ...body,
    handoffFingerprint: sha256TerminalBenchAlphaParityArchive(body)
  };
}

function sha256CanonicalJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(sortJson(value)), "utf8").digest("hex");
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortJson(item)])
    );
  }
  return value;
}

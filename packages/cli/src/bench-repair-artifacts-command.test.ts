import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FileTerminalBenchRepairCheckpointStore,
  FileTerminalBenchWorkspaceSnapshotStore,
  SqliteTerminalBenchRepairRunStore,
  type TerminalBenchRepairRunResult,
  type TerminalBenchRepairStepResult,
  type TerminalBenchWorkspaceSnapshot
} from "@omega/bench";
import {
  benchRepairCheckpointGetCommand,
  benchRepairCheckpointsCommand,
  benchRepairGetCommand,
  benchRepairListCommand,
  benchRepairRegressionCommand,
  benchRepairReportCommand,
  benchRepairSnapshotGetCommand,
  benchRepairSnapshotsCommand
} from "./bench-repair-artifacts-command.js";

describe("bench repair artifact CLI commands", () => {
  it("lists, gets, reports, and exports persisted repair attempts", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-repair-artifacts-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const repairStorePath = path.join(tmp, "repairs.sqlite");
      const store = await SqliteTerminalBenchRepairRunStore.open(repairStorePath);
      try {
        await store.save({
          providerId: "test-provider",
          sandboxMode: "local",
          result: repairResult("repair-failed", "task-a", "failed", "syntax_or_compile_error")
        });
        await store.save({
          providerId: "test-provider",
          sandboxMode: "local",
          result: repairResult("repair-passed", "task-a", "passed")
        });
      } finally {
        store.close();
      }

      const list = await captureJson(writes, () => benchRepairListCommand([
        "--repair-store",
        repairStorePath,
        "--failure-category",
        "syntax_or_compile",
        "--json"
      ]));
      expect(list.exitCode).toBe(0);
      expect(list.output).toMatchObject({
        store: repairStorePath,
        count: 1,
        records: [
          {
            id: "repair-failed",
            taskId: "task-a",
            status: "failed",
            failureAnalysis: {
              primaryCategory: "syntax_or_compile_error"
            }
          }
        ]
      });

      const get = await captureJson(writes, () => benchRepairGetCommand([
        "repair-failed",
        "--repair-store",
        repairStorePath,
        "--json"
      ]));
      expect(get.exitCode).toBe(0);
      expect(get.output).toMatchObject({
        found: true,
        record: {
          id: "repair-failed",
          failureAnalysis: {
            primaryCategory: "syntax_or_compile_error"
          }
        }
      });

      const report = await captureJson(writes, () => benchRepairReportCommand([
        "--repair-store",
        repairStorePath,
        "--task-id",
        "task-a",
        "--json"
      ]));
      expect(report.exitCode).toBe(0);
      expect(report.output.report).toMatchObject({
        totalRuns: 2,
        statusCounts: {
          passed: 1,
          failed: 1,
          error: 0
        },
        categoryCounts: {
          syntax_or_compile_error: 1
        }
      });

      const out = path.join(tmp, "regressions", "repair.eval.json");
      const regression = await captureJson(writes, () => benchRepairRegressionCommand([
        "repair-failed",
        "--repair-store",
        repairStorePath,
        "--out",
        out,
        "--json"
      ]));
      expect(regression.exitCode).toBe(0);
      expect(regression.output).toMatchObject({
        out,
        cases: 1,
        sourceRepairRunId: "repair-failed",
        taskId: "task-a",
        taskInputIncluded: false,
        replayable: false,
        primaryFailureCategory: "syntax_or_compile_error"
      });
      expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
        metadata: {
          taskInputIncluded: false,
          benchmarkPrivate: true
        }
      });
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("lists and gets persisted checkpoints and workspace snapshots", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-repair-ledger-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const snapshotStorePath = path.join(tmp, "snapshots.json");
      const checkpointStorePath = path.join(tmp, "checkpoints.json");
      const snapshot = await new FileTerminalBenchWorkspaceSnapshotStore(snapshotStorePath).save(workspaceSnapshot());
      const checkpoint = await new FileTerminalBenchRepairCheckpointStore(checkpointStorePath).save({
        runId: "repair-ledger",
        taskId: "task-a",
        status: "phase_completed",
        sequence: 1,
        iteration: 0,
        branchId: "main",
        inheritedSteps: 0,
        iterationsCompleted: 1,
        stepId: "inspect",
        phase: "inspect",
        steps: [repairStep()],
        workspaceSnapshot: {
          id: snapshot.id,
          fingerprint: snapshot.fingerprint,
          fileCount: snapshot.fileCount,
          skippedCount: snapshot.skippedCount,
          totalBytes: snapshot.totalBytes
        }
      });

      const checkpointList = await captureJson(writes, () => benchRepairCheckpointsCommand([
        "--checkpoint-store",
        checkpointStorePath,
        "--status",
        "phase_completed",
        "--json"
      ]));
      expect(checkpointList.exitCode).toBe(0);
      expect(checkpointList.output).toMatchObject({
        count: 1,
        checkpoints: [
          {
            id: checkpoint.id,
            runId: "repair-ledger",
            taskId: "task-a",
            status: "phase_completed",
            resumableSteps: 1
          }
        ]
      });

      const checkpointGet = await captureJson(writes, () => benchRepairCheckpointGetCommand([
        checkpoint.id,
        "--checkpoint-store",
        checkpointStorePath,
        "--json"
      ]));
      expect(checkpointGet.exitCode).toBe(0);
      expect(checkpointGet.output.resumableSteps).toHaveLength(1);
      expect(checkpointGet.output.checkpoint.workspaceSnapshot).toMatchObject({
        id: snapshot.id,
        fileCount: 1
      });

      const snapshotList = await captureJson(writes, () => benchRepairSnapshotsCommand([
        "--snapshot-store",
        snapshotStorePath,
        "--status",
        "phase_completed",
        "--json"
      ]));
      expect(snapshotList.exitCode).toBe(0);
      expect(snapshotList.output).toMatchObject({
        count: 1,
        snapshots: [
          {
            id: snapshot.id,
            taskId: "task-a",
            benchmarkPrivate: true
          }
        ]
      });

      const snapshotGet = await captureJson(writes, () => benchRepairSnapshotGetCommand([
        snapshot.id,
        "--snapshot-store",
        snapshotStorePath,
        "--json"
      ]));
      expect(snapshotGet.exitCode).toBe(0);
      expect(snapshotGet.output.files).toEqual([
        {
          path: "answer.txt",
          sha256: "a".repeat(64),
          bytes: 5
        }
      ]);
      expect(snapshotGet.output.skipped).toEqual([
        {
          path: "solution.sh",
          reason: "forbidden"
        }
      ]);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function captureJson(
  writes: string[],
  action: () => Promise<number>
): Promise<{ readonly exitCode: number; readonly output: any }> {
  writes.length = 0;
  const exitCode = await action();
  return {
    exitCode,
    output: JSON.parse(writes.join("")) as any
  };
}

function repairResult(
  id: string,
  taskId: string,
  status: "passed" | "failed",
  primaryCategory?: "syntax_or_compile_error"
): TerminalBenchRepairRunResult {
  return {
    id,
    taskId,
    status,
    inheritedSteps: 0,
    startedAt: "2026-06-04T00:00:00.000Z",
    endedAt: "2026-06-04T00:00:01.000Z",
    durationMs: 1_000,
    iterationsCompleted: 1,
    steps: [repairStep(status === "passed" ? "validation-passed" : "validation-failed")],
    finalValidation: {
      taskId,
      passed: status === "passed",
      durationMs: 1_000,
      command: "pnpm test",
      pristineGraded: true,
      result: {
        exitCode: status === "passed" ? 0 : 1,
        stdout: status === "passed" ? "ok" : "",
        stderr: status === "passed" ? "" : "compile failed",
        timedOut: false
      }
    },
    ...(primaryCategory !== undefined
      ? {
          failureAnalysis: {
            generatedAt: "2026-06-04T00:00:01.000Z",
            primaryCategory,
            findings: [],
            learningSignals: [],
            finalExitCode: 1,
            finalTimedOut: false
          }
        }
      : {})
  };
}

function repairStep(status: TerminalBenchRepairStepResult["status"] = "completed"): TerminalBenchRepairStepResult {
  return {
    iteration: 0,
    stepId: "inspect",
    phase: "inspect",
    title: "Inspect task",
    status,
    durationMs: 100,
    runId: "run-inspect",
    traceId: "trace-inspect",
    outputPreview: "checked workspace",
    toolResults: []
  };
}

function workspaceSnapshot(): TerminalBenchWorkspaceSnapshot {
  return {
    id: "tb_snapshot_test",
    taskId: "task-a",
    runId: "repair-ledger",
    checkpointId: "checkpoint-ledger",
    branchId: "main",
    status: "phase_completed",
    sequence: 1,
    iteration: 0,
    stepId: "inspect",
    phase: "inspect",
    sandboxMode: "local",
    createdAt: "2026-06-04T00:00:00.000Z",
    files: [
      {
        path: "answer.txt",
        sha256: "a".repeat(64),
        bytes: 5
      }
    ],
    skipped: [
      {
        path: "solution.sh",
        reason: "forbidden"
      }
    ],
    fileCount: 1,
    skippedCount: 1,
    totalBytes: 5,
    fingerprint: "b".repeat(64),
    forbiddenPaths: ["solution.sh"],
    maxFiles: 2_000,
    maxFileBytes: 512_000,
    benchmarkPrivate: true
  };
}

describe("bench repair artifact CLI commands: text printers, refusals and filters", () => {
  async function seeded(): Promise<{ tmp: string; repairStore: string; checkpointStore: string; snapshotStore: string; checkpointId: string; snapshotId: string }> {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-repair-text-"));
    const repairStore = path.join(tmp, "repairs.sqlite");
    const store = await SqliteTerminalBenchRepairRunStore.open(repairStore);
    try {
      await store.save({ providerId: "p", sandboxMode: "local", result: repairResult("run-fail", "task-a", "failed", "syntax_or_compile_error") });
      await store.save({ providerId: "p", sandboxMode: "local", result: repairResult("run-pass", "task-b", "passed") });
    } finally {
      store.close();
    }
    const snapshotStore = path.join(tmp, "snapshots.json");
    const snapshot = await new FileTerminalBenchWorkspaceSnapshotStore(snapshotStore).save(workspaceSnapshot());
    const checkpointStore = path.join(tmp, "checkpoints.json");
    const checkpoint = await new FileTerminalBenchRepairCheckpointStore(checkpointStore).save({
      runId: "run-fail", taskId: "task-a", status: "phase_completed", sequence: 1, iteration: 0, branchId: "main", inheritedSteps: 0,
      iterationsCompleted: 1, stepId: "inspect", phase: "inspect", steps: [repairStep()],
      workspaceSnapshot: { id: snapshot.id, fingerprint: snapshot.fingerprint, fileCount: snapshot.fileCount, skippedCount: snapshot.skippedCount, totalBytes: snapshot.totalBytes }
    });
    return { tmp, repairStore, checkpointStore, snapshotStore, checkpointId: checkpoint.id, snapshotId: snapshot.id };
  }

  async function text(action: () => Promise<number>): Promise<{ code: number; out: string }> {
    let out = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { out += String(c); return true; }) as typeof process.stdout.write);
    try {
      return { code: await action(), out };
    } finally {
      spy.mockRestore();
    }
  }

  it("prints human-readable list/get/report/regression/checkpoint/snapshot views of the same data", async () => {
    const s = await seeded();
    try {
      const list = await text(() => benchRepairListCommand(["--repair-store", s.repairStore]));
      expect(list.out).toContain("Runs: 2");
      expect(list.out).toContain("- run-fail: failed task=task-a failure=syntax_or_compile_error steps=1 inherited=0");
      expect(list.out).toContain("- run-pass: passed task=task-b steps=1 inherited=0");

      const filtered = await text(() => benchRepairListCommand(["--repair-store", s.repairStore, "--status", "passed", "--task-id", "task-b", "--limit", "1"]));
      expect(filtered.out).toContain("Runs: 1");
      expect(filtered.out).not.toContain("run-fail");

      const get = await text(() => benchRepairGetCommand(["run-fail", "--repair-store", s.repairStore]));
      expect(get.out).toContain("Repair run: run-fail");
      expect(get.out).toContain("Failure category: syntax_or_compile_error");
      expect(get.out).toContain("Final validation: failed");
      expect(get.out).toContain("- i0 [inspect] validation-failed run=run-inspect tools=0");
      expect(get.out).toContain("Learning signals:");

      const missing = await text(() => benchRepairGetCommand(["nope", "--repair-store", s.repairStore]));
      expect(missing).toEqual({ code: 0, out: "Repair run not found: nope\n" });
      const missingJson = await text(() => benchRepairGetCommand(["--id", "nope", "--repair-store", s.repairStore, "--json"]));
      expect(JSON.parse(missingJson.out)).toMatchObject({ found: false, id: "nope" });

      const report = await text(() => benchRepairReportCommand(["--repair-store", s.repairStore]));
      expect(report.out).toContain("Runs: 2");
      expect(report.out).toContain("Status: passed=1 failed=1 error=0");
      expect(report.out).toContain("- syntax_or_compile_error: 1");
      const emptyReport = await text(() => benchRepairReportCommand(["--repair-store", s.repairStore, "--failure-category", "tool"]));
      expect(emptyReport.out).toContain("Runs: 0");
      expect(emptyReport.out).toContain("Failure categories:\n- none");

      const out = path.join(s.tmp, "reg.json");
      const reg = await text(() => benchRepairRegressionCommand(["run-fail", "--repair-store", s.repairStore, "--out", out, "--reviewed-by", "qa"]));
      expect(reg.out).toContain("Task input included: no");
      expect(reg.out).toContain("Replayable: no");
      expect(reg.out).toContain("Primary failure category: syntax_or_compile_error");

      const cps = await text(() => benchRepairCheckpointsCommand(["--repair-checkpoint-store", s.checkpointStore, "--task-id", "task-a", "--run-id", "run-fail", "--branch-id", "main", "--limit", "5"]));
      expect(cps.out).toContain("Checkpoints: 1");
      expect(cps.out).toContain(`- ${s.checkpointId}: phase_completed run=run-fail task=task-a branch=main step=inspect resumable=1`);
      const cpGet = await text(() => benchRepairCheckpointGetCommand(["--id", s.checkpointId, "--checkpoint-store", s.checkpointStore]));
      expect(cpGet.out).toContain("Phase: inspect");
      expect(cpGet.out).toContain(`Workspace snapshot: ${s.snapshotId} files=1 skipped=1`);

      const snaps = await text(() => benchRepairSnapshotsCommand(["--workspace-snapshot-store", s.snapshotStore, "--task-id", "task-a", "--run-id", "repair-ledger", "--checkpoint-id", "checkpoint-ledger", "--branch-id", "main"]));
      expect(snaps.out).toContain("Snapshots: 1");
      expect(snaps.out).toContain("files=1 skipped=1");
      const snapGet = await text(() => benchRepairSnapshotGetCommand(["--id", s.snapshotId, "--snapshot-store", s.snapshotStore]));
      expect(snapGet.out).toContain("Benchmark private: yes");
      expect(snapGet.out).toContain("- answer.txt 5b aaaaaaaaaaaa");
      expect(snapGet.out).toContain("- solution.sh forbidden");
    } finally {
      await rm(s.tmp, { recursive: true, force: true });
    }
  });

  it("refuses missing store flags, ids, unknown ids and unsupported filter values", async () => {
    const s = await seeded();
    try {
      await expect(benchRepairListCommand([])).rejects.toThrow("--repair-store is required.");
      await expect(benchRepairCheckpointsCommand([])).rejects.toThrow("--checkpoint-store is required.");
      await expect(benchRepairSnapshotsCommand([])).rejects.toThrow("--snapshot-store is required.");
      await expect(benchRepairGetCommand(["--repair-store", s.repairStore])).rejects.toThrow("Usage: omega bench repair-get");
      await expect(benchRepairCheckpointGetCommand(["--checkpoint-store", s.checkpointStore])).rejects.toThrow("Usage: omega bench repair-checkpoint-get");
      await expect(benchRepairSnapshotGetCommand(["--snapshot-store", s.snapshotStore])).rejects.toThrow("Usage: omega bench repair-snapshot-get");
      await expect(benchRepairCheckpointGetCommand(["nope", "--checkpoint-store", s.checkpointStore])).rejects.toThrow("Repair checkpoint not found: nope");
      await expect(benchRepairSnapshotGetCommand(["nope", "--snapshot-store", s.snapshotStore])).rejects.toThrow("Workspace snapshot not found: nope");
      await expect(benchRepairRegressionCommand(["run-fail", "--repair-store", s.repairStore])).rejects.toThrow("Usage: omega bench repair-regression");
      await expect(benchRepairRegressionCommand(["--repair-store", s.repairStore, "--out", path.join(s.tmp, "x.json")])).rejects.toThrow("Usage: omega bench repair-regression");
      await expect(benchRepairRegressionCommand(["ghost", "--repair-store", s.repairStore, "--out", path.join(s.tmp, "x.json")])).rejects.toThrow("Repair run not found: ghost");
      await expect(benchRepairListCommand(["--repair-store", s.repairStore, "--status", "weird"])).rejects.toThrow("Unsupported repair status: weird");
      await expect(benchRepairListCommand(["--repair-store", s.repairStore, "--failure-category", "weird"])).rejects.toThrow("Unsupported repair failure category: weird");
      await expect(benchRepairCheckpointsCommand(["--checkpoint-store", s.checkpointStore, "--status", "weird"])).rejects.toThrow("Unsupported repair checkpoint status: weird");
    } finally {
      await rm(s.tmp, { recursive: true, force: true });
    }
  });

  it("a malformed --limit is an error, never silently ignored (it would return every record)", async () => {
    const s = await seeded();
    try {
      for (const bad of ["abc", "0", "-3", "1.5x"]) {
        await expect(benchRepairListCommand(["--repair-store", s.repairStore, "--limit", bad]), bad).rejects.toThrow("--limit must be a positive integer.");
      }
      await expect(benchRepairCheckpointsCommand(["--checkpoint-store", s.checkpointStore, "--limit", "zero"])).rejects.toThrow("--limit must be a positive integer.");
      const two = await text(() => benchRepairListCommand(["--repair-store", s.repairStore, "--limit", "2"]));
      expect(two.out).toContain("Runs: 2");
    } finally {
      await rm(s.tmp, { recursive: true, force: true });
    }
  });
});

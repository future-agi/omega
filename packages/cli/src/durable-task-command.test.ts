import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentSpec } from "@omega/core";
import {
  durableTaskCommand,
  durableTaskDueRunCommand,
  durableTaskSchedulePlanCommand
} from "./durable-task-command.js";
import { readStoreJson } from "../../../scripts/lib/store-text.mjs";

describe("durable-task CLI command", () => {
  it("creates deterministic schedule plans from CLI args", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-durable-task-plan-cli-"));
    try {
      const outPath = path.join(tmp, "schedule-plan.json");
      const output = await runCommandJson(() => durableTaskSchedulePlanCommand([
        "--schedule-id",
        "nightly-memory",
        "--task-id",
        "memory-consolidation",
        "--cadence",
        "interval",
        "--interval-ms",
        "3600000",
        "--last-run-at",
        "2026-06-08T00:00:00.000Z",
        "--now",
        "2026-06-08T01:00:00.000Z",
        "--expected-step-id",
        "compact",
        "--metadata",
        "scope=workspace",
        "--out",
        outPath,
        "--json"
      ]));

      expect(output).toMatchObject({
        out: outPath,
        plan: {
          protocol: "omega-durable-task-schedule/v0",
          scheduleId: "nightly-memory",
          taskId: "memory-consolidation",
          due: true,
          dueReason: "interval_elapsed",
          nextEpochId: "memory-consolidation-20260608T010000Z",
          expectedStepIds: ["compact"],
          metadata: {
            scope: "workspace"
          }
        }
      });
      expect(JSON.parse(await readFile(outPath, "utf8"))).toMatchObject({
        scheduleId: "nightly-memory",
        nextEpochId: "memory-consolidation-20260608T010000Z"
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("queues due schedules as idempotent durable runs", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-durable-task-due-run-cli-"));
    try {
      const specPath = path.join(tmp, "omega.agent.json");
      const runStorePath = path.join(tmp, "runs.json");
      await writeFile(specPath, `${JSON.stringify(agentSpec(), null, 2)}\n`, "utf8");

      const first = await runCommandJson(() => durableTaskDueRunCommand([
        "--spec",
        specPath,
        "--run-store",
        runStorePath,
        "--schedule-id",
        "nightly-memory",
        "--task-id",
        "memory-consolidation",
        "--cadence",
        "daily",
        "--now",
        "2026-06-08T01:00:00.000Z",
        "--force",
        "--input-template",
        "run {taskId} at {epochId}",
        "--json"
      ]));

      expect(first).toMatchObject({
        runStore: runStorePath,
        receipt: {
          protocol: "omega-durable-task-schedule-run/v0",
          counts: {
            schedules: 1,
            due: 1,
            queued: 1,
            alreadyQueued: 0,
            skipped: 0
          },
          records: [
            expect.objectContaining({
              scheduleId: "nightly-memory",
              taskId: "memory-consolidation",
              queued: true,
              alreadyQueued: false
            })
          ]
        },
        runs: [
          expect.objectContaining({
            status: "queued",
            agentId: "durable_task_cli_agent",
            metadata: expect.objectContaining({
              durableTaskScheduleId: "nightly-memory",
              durableTaskId: "memory-consolidation"
            })
          })
        ]
      });
      expect(first.runs[0].input).toBeUndefined();

      const second = await runCommandJson(() => durableTaskCommand([
        "due-run",
        "--spec",
        specPath,
        "--run-store",
        runStorePath,
        "--schedule-id",
        "nightly-memory",
        "--task-id",
        "memory-consolidation",
        "--cadence",
        "daily",
        "--now",
        "2026-06-08T01:00:00.000Z",
        "--force",
        "--json"
      ]));

      expect(second).toMatchObject({
        receipt: {
          counts: {
            schedules: 1,
            due: 1,
            queued: 0,
            alreadyQueued: 1,
            skipped: 0
          },
          records: [
            expect.objectContaining({
              scheduleId: "nightly-memory",
              queued: false,
              alreadyQueued: true
            })
          ]
        }
      });
      expect(second.runs).toHaveLength(1);

      const stored = await readStoreJson(runStorePath) as Array<{
        readonly input?: { readonly input?: string };
        readonly metadata?: Record<string, unknown>;
      }>;
      expect(stored).toHaveLength(1);
      expect(stored[0]?.input?.input).toBe("run memory-consolidation at memory-consolidation-20260608T010000Z");
      expect(stored[0]?.metadata).toMatchObject({
        durableTaskScheduleRunKey: "nightly-memory::memory-consolidation::memory-consolidation-20260608T010000Z"
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("help lists the due-run schedule flags, the manual default and the cron contract", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(durableTaskCommand(["--help"])).resolves.toBe(0);
    } finally {
      restore();
    }
    const help = output();
    const dueRunLine = help.split("\n").find((line) => line.includes("omega durable-task due-run")) ?? "";
    for (const flag of ["--cadence", "--interval-ms", "--last-run-at", "--force", "--input", "--limit"]) {
      expect(dueRunLine).toContain(flag);
    }
    expect(help).toMatch(/cadence defaults to manual/i);
    expect(help).toMatch(/--last-run-at/);
    expect(help).toMatch(/advance it after each/i);
  });

  // W-054: due-run reads --agent (alias of --spec), --input-json, --input-template, --paused and
  // --reason, but neither the help nor the usage error named them.
  it("help and the usage error name --agent, --input-json, --input-template, --paused and --reason", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(durableTaskCommand(["--help"])).resolves.toBe(0);
    } finally {
      restore();
    }
    const dueRunLine = output().split("\n").find((line) => line.includes("omega durable-task due-run")) ?? "";
    const usageError = await durableTaskDueRunCommand([]).then(
      () => "",
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    );
    for (const text of [dueRunLine, usageError]) {
      for (const flag of ["--spec omega.agent.json|--agent omega.agent.json", "--input-json", "--input-template", "--paused", "--reason"]) {
        expect(text).toContain(flag);
      }
    }
  });

  it("the flags the help names work: --agent, --input-json, --paused and --reason reach the queued run", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-durable-task-due-run-flags-"));
    try {
      const specPath = path.join(tmp, "omega.agent.json");
      const runStorePath = path.join(tmp, "runs.json");
      await writeFile(specPath, `${JSON.stringify(agentSpec(), null, 2)}\n`, "utf8");
      const output = await runCommandJson(() => durableTaskDueRunCommand([
        "--agent",
        specPath,
        "--run-store",
        runStorePath,
        "--schedule-id",
        "s3",
        "--task-id",
        "t3",
        "--force",
        "--input-json",
        '{"task":"compact"}',
        "--paused",
        "--reason",
        "waiting for review",
        "--json"
      ]));
      expect(output.receipt.counts).toMatchObject({ due: 1, queued: 1 });
      const stored = await readStoreJson(runStorePath) as Array<{
        readonly status?: string;
        readonly input?: { readonly input?: string };
        readonly checkpoints?: Array<{ readonly status?: string; readonly reason?: string }>;
      }>;
      expect(stored).toHaveLength(1);
      expect(stored[0]?.status).toBe("paused");
      expect(stored[0]?.input?.input).toBe('{"task":"compact"}');
      expect(stored[0]?.checkpoints).toEqual(expect.arrayContaining([expect.objectContaining({ status: "paused", reason: "waiting for review" })]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("pins the manual default: without --cadence a due-run schedule is not due and queues nothing", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-durable-task-manual-default-"));
    try {
      const specPath = path.join(tmp, "omega.agent.json");
      await writeFile(specPath, `${JSON.stringify(agentSpec(), null, 2)}\n`, "utf8");
      const output = await runCommandJson(() => durableTaskDueRunCommand([
        "--spec",
        specPath,
        "--run-store",
        path.join(tmp, "runs.json"),
        "--schedule-id",
        "s2",
        "--task-id",
        "t2",
        "--json"
      ]));
      expect(output.receipt.counts).toMatchObject({ schedules: 1, due: 0, queued: 0, skipped: 1 });
      expect(output.receipt.records[0]).toMatchObject({ due: false, dueReason: "manual", queued: false });
      expect(output.runs).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("durable-task due-run state from the run store", () => {
  const dueRun = (specPath: string, runStorePath: string, now: string, ...extra: string[]) =>
    runCommandJson(() => durableTaskDueRunCommand([
      "--spec", specPath, "--run-store", runStorePath,
      "--schedule-id", "nightly", "--task-id", "report", "--cadence", "daily",
      "--now", now, ...extra, "--json"
    ]));

  async function withSpec(run: (specPath: string, runStorePath: string) => Promise<void>): Promise<void> {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-durable-task-due-run-state-"));
    try {
      const specPath = path.join(tmp, "omega.agent.json");
      await writeFile(specPath, `${JSON.stringify(agentSpec(), null, 2)}\n`, "utf8");
      await run(specPath, path.join(tmp, "runs.json"));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  it("remembers the last queued epoch: a second check inside the interval queues nothing", async () => {
    await withSpec(async (specPath, runStorePath) => {
      const first = await dueRun(specPath, runStorePath, "2026-09-27T02:00:00.000Z");
      expect(first.receipt.counts).toMatchObject({ queued: 1 });
      expect(first.receipt.records[0]).toMatchObject({ dueReason: "never_run", nextEpochId: "report-20260927T020000Z" });

      const second = await dueRun(specPath, runStorePath, "2026-09-27T02:05:00.000Z");
      expect(second.receipt.counts).toMatchObject({ due: 0, queued: 0, skipped: 1 });
      expect(second.receipt.records[0]).toMatchObject({ due: false, dueReason: "not_due" });
      expect(second.runs).toEqual([]);

      const nextDay = await dueRun(specPath, runStorePath, "2026-09-28T02:01:00.000Z");
      expect(nextDay.receipt.counts).toMatchObject({ queued: 1 });
      expect(nextDay.receipt.records[0]).toMatchObject({ dueReason: "interval_elapsed", nextEpochId: "report-20260928T020000Z" });

      const stored = await readStoreJson(runStorePath) as unknown[];
      expect(stored).toHaveLength(2);
    });
  });

  it("lets --last-run-at override the run store, and keeps other schedules apart", async () => {
    await withSpec(async (specPath, runStorePath) => {
      await dueRun(specPath, runStorePath, "2026-09-27T02:00:00.000Z");
      const explicit = await dueRun(specPath, runStorePath, "2026-09-27T02:05:00.000Z", "--last-run-at", "2026-09-25T02:00:00.000Z");
      expect(explicit.receipt.records[0]).toMatchObject({ dueReason: "interval_elapsed", nextEpochId: "report-20260926T020000Z" });
      expect(explicit.receipt.counts).toMatchObject({ queued: 1 });

      const other = await runCommandJson(() => durableTaskDueRunCommand([
        "--spec", specPath, "--run-store", runStorePath,
        "--schedule-id", "weekly", "--task-id", "report", "--cadence", "daily",
        "--now", "2026-09-27T02:05:00.000Z", "--json"
      ]));
      expect(other.receipt.records[0]).toMatchObject({ dueReason: "never_run", nextEpochId: "report-20260927T020500Z" });
    });
  });
});

async function runCommandJson(run: () => Promise<number>, expectedCode = 0): Promise<any> {
  const { output, restore } = captureStdout();
  try {
    await expect(run()).resolves.toBe(expectedCode);
    return JSON.parse(output());
  } finally {
    restore();
  }
}

function captureStdout(): { output(): string; restore(): void } {
  let stdout = "";
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  return {
    output: () => stdout,
    restore: () => writeSpy.mockRestore()
  };
}

function agentSpec(): AgentSpec {
  return {
    id: "durable_task_cli_agent",
    name: "Durable Task CLI Agent",
    instructions: "Handle queued durable task epochs.",
    model: "echo"
  };
}

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileOmegaDurableTaskJournalStore, type ToolExecutionContext } from "@omega/core";
import stringWidth from "string-width";
import { expect, it, vi } from "vitest";
import type { BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { formatOrchestrationChip } from "./orchestration-script-chip.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { createBackgroundLaneLauncher } from "./orchestration-script-lanes.js";
import { resolveOrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { createOrchestrationRunRegistry, type OrchestrationLiveRun } from "./orchestration-script-registry.js";
import { orchestrationRunLaneCaps } from "./orchestration-script-run.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { RUN_A, TEST_ROSTER, waitUntil } from "./orchestration-script.test-helper.js";

it.each([80, 96])("UX-e keeps the live phase chip within %i terminal columns", (columns) => {
  const limits = resolveOrchestrationScriptLimits({});
  const run: OrchestrationLiveRun = {
    runId: RUN_A, scriptSha256: "a".repeat(64), startedAtMs: 1_000, phase: `review ${"界".repeat(44)}`,
    snapshot: {
      runId: RUN_A, attempt: 1, status: "running", scriptHash: "a".repeat(64), scriptChanged: false,
      counts: { requested: 248, replayed: 14, launched: 193, running: 8, queued: 41, succeeded: 156, failed: 29 },
      logs: [], limits, laneCaps: orchestrationRunLaneCaps(limits), approval: "unbound", sandbox: "inline"
    }
  };
  // The formatter's expected width argument is optional so width-free callers retain their existing rendering.
  const formatAtWidth: (run: OrchestrationLiveRun, timeMs: number, columns: number) => string = formatOrchestrationChip;
  const chip = formatAtWidth(run, 3_721_000, columns);
  expect(chip).toContain(RUN_A);
  expect(chip).toContain("8 running");
  expect(chip).not.toContain("\n");
  expect(stringWidth(chip), chip).toBeLessThanOrEqual(columns);
});

it("UX-f /scripts inspect shows the running lane ID on the attempt that started or adopted it", async () => {
  const omega = fileURLToPath(new URL("../../../../.omega/", import.meta.url));
  mkdirSync(omega, { recursive: true });
  const workspaceRoot = mkdtempSync(path.join(omega, "orch-live-inspect-"));
  const runs = createOrchestrationRunRegistry();
  const tasks: ChatBackgroundTask[] = [];
  let laneLookups = 0;
  let settleLane!: () => void;
  const lane = new Promise<void>((resolve) => { settleLane = resolve; });
  const taskId = "bg-37";
  const runtime = {
    async startBackgroundTaskFromTool(spec: BackgroundTaskToolStartSpec) {
      const task: ChatBackgroundTask = {
        id: taskId, target: spec.agentId, task: spec.task, status: "running", startedAt: "2026-01-01T00:00:00.000Z",
        carriedTurns: 0, promise: lane,
        ...(spec.scriptLane !== undefined ? { scriptLane: spec.scriptLane } : {})
      };
      tasks.push(task);
      return { ok: true, id: taskId };
    },
    getBackgroundTasks() {
      laneLookups += 1;
      return tasks;
    }
  };
  const journalPath = (runId: string) => orchestrationJournalPath(workspaceRoot, runId);
  const journal = new FileOmegaDurableTaskJournalStore(journalPath(RUN_A));
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: (options) => createBackgroundLaneLauncher(runtime, options), getSubagents: () => TEST_ROSTER,
    openJournal: () => journal, journalPath,
    host: createInlineInterpreterHost(), env: {}, runs, newRunId: () => RUN_A
  });
  let out = "";
  const [command] = createOrchestrationScriptSlashCommands({
    io: { stdout: { write: (chunk) => { out += chunk; return true; } } },
    json: false, workspaceRoot, getRuns: () => runs
  });
  const inspect = async (json = false) => {
    out = "";
    await command!.run(`/scripts inspect ${RUN_A}${json ? " --json" : ""}`, {});
    return out;
  };
  const call = { script: "return await agent('review fixtures');" };
  const context = { sessionId: workspaceRoot, userId: "fixture-operator" } as ToolExecutionContext;
  const waitMs = 60_000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let pending = tool.execute({ ...call, waitMs }, context);
  try {
    await vi.waitFor(() => {
      expect(tasks[0]?.status).toBe("running");
      expect(runs.get(RUN_A)?.snapshot.counts.running).toBe(1);
    });
    expect(tasks[0]?.scriptLane).toMatchObject({ runId: RUN_A, stepId: expect.stringMatching(/^agent\//u) });
    const live = await inspect();
    expect(live).toMatch(/Attempt 1 · running/u);
    expect(live).toMatch(/researcher · started · lane bg-37/u);
    const step = { stepId: tasks[0]?.scriptLane?.stepId, status: "started" };
    expect(JSON.parse(await inspect(true)).scripts.run.steps).toMatchObject([{ ...step, attempt: 1, laneTaskId: taskId }]);

    await vi.advanceTimersByTimeAsync(waitMs);
    await expect(pending).resolves.toMatchObject({ status: "paused", reason: "wait_elapsed" });
    vi.useRealTimers();
    expect(runs.get(RUN_A)).toBeUndefined();
    expect(tasks[0]?.status).toBe("running");
    expect.soft(await inspect()).toMatch(/researcher · started · lane bg-37/u);
    expect.soft(JSON.parse(await inspect(true)).scripts.run.steps).toMatchObject([{ ...step, attempt: 1, laneTaskId: taskId }]);

    // A relaunch adopts the running lane: it writes no second started record and the lane stays on attempt 1.
    const lookupsBeforeAdoption = laneLookups;
    pending = tool.execute({ ...call, runId: RUN_A }, context);
    await waitUntil(() => laneLookups > lookupsBeforeAdoption);
    const adopted = await inspect();
    expect(adopted).toMatch(/Attempt 2 · running/u);
    expect(adopted).toMatch(/researcher · started · lane bg-37/u);
    expect(JSON.parse(await inspect(true)).scripts.run.steps).toMatchObject([{ ...step, attempt: 1, laneTaskId: taskId }]);
    expect(tasks).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    const task = tasks[0];
    if (task !== undefined) {
      task.status = "done";
      task.result = "fixture checked";
    }
    settleLane();
    await pending;
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

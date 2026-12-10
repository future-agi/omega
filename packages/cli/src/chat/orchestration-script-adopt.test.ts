import {
  InMemoryOmegaDurableTaskJournalStore,
  type JsonObject,
  type JsonValue,
  type ToolExecutionContext
} from "@omega/core";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBackgroundLaneSlashCommands, formatBackgroundContinueReceipt } from "./background-lane-surface.js";
import { CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL, type ChatBackgroundScriptLaneRef } from "./background-script-lane.js";
import type { BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import type { ChatBackgroundTask, ChatBackgroundTaskStatus } from "./background-tasks.js";
import { createLaneFixture, ScriptedProvider, settle } from "./lane-runtime-fixture.test-helper.js";
import { recordOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { loadOrchestrationReplay, ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID } from "./orchestration-script-journal.js";
import { createBackgroundLaneLauncher, type OrchestrationBackgroundRuntime, type OrchestrationLaneLauncher } from "./orchestration-script-lanes.js";
import { createOrchestrationRunRegistry } from "./orchestration-script-registry.js";
import { loadOrchestrationScriptParser } from "./orchestration-script-scan.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { RUN_A, RUN_B, TEST_ROSTER, waitUntil } from "./orchestration-script.test-helper.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";

const startedAt = "2026-01-01T00:00:00.000Z";
const label = "notes\u001b[2J\u202e\nfor review";
const ref: ChatBackgroundScriptLaneRef = {
  protocol: CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL,
  runId: RUN_A,
  stepId: "agent/0123456789abcdef0123456789abcdef/0",
  label
};
const request = { runId: RUN_A, stepId: ref.stepId, agentId: "researcher", prompt: "read the fixture", label };
const options = { runId: RUN_A, carryHistory: false };

function fakeRuntime() {
  const tasks: ChatBackgroundTask[] = [];
  const starts: BackgroundTaskToolStartSpec[] = [];
  const cancels: string[] = [];
  const finishes = new Map<string, () => void>();
  let lookups = 0;
  function finish(id: string, status: Exclude<ChatBackgroundTaskStatus, "running">): void {
    const task = tasks.find((candidate) => candidate.id === id);
    if (task === undefined) throw new Error(`missing fixture lane ${id}`);
    task.status = status;
    if (status === "done") task.result = "fixture answer";
    else task.error = `lane ${status}`;
    finishes.get(id)?.();
    finishes.delete(id);
  }
  const runtime: OrchestrationBackgroundRuntime = {
    async startBackgroundTaskFromTool(spec) {
      starts.push(spec);
      const id = `bg-${starts.length}`;
      tasks.push({
        id, target: spec.agentId, task: spec.task, status: "running", startedAt, carriedTurns: 0,
        promise: new Promise<void>((resolve) => { finishes.set(id, resolve); }),
        ...(spec.scriptLane !== undefined ? { scriptLane: spec.scriptLane } : {})
      });
      return { ok: true, id };
    },
    getBackgroundTasks() {
      lookups += 1;
      return tasks;
    },
    async cancelBackgroundTask(id) {
      cancels.push(id);
      finish(id, "cancelled");
      return "cancelled";
    }
  };
  return { runtime, tasks, starts, cancels, finish, lookupCount: () => lookups };
}

let nextFixture = 0;
// The run lock sits next to the journal, so the journal directory must be writable.
const WORK = mkdtempSync(path.join(tmpdir(), "omega-orchestration-adopt-"));

function toolFixture(runtime: OrchestrationBackgroundRuntime, script = "return await agent('read the fixture', { label: 'review' });") {
  const workspace = `${WORK}/orchestration-script-adopt-${++nextFixture}`;
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const runs = createOrchestrationRunRegistry();
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: (lanes) => createBackgroundLaneLauncher(runtime, lanes),
    getSubagents: () => TEST_ROSTER,
    openJournal: () => journal,
    journalPath: (runId) => `${workspace}/.omega/orchestration-scripts/${runId}/journal.json`,
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A,
    runs
  });
  const execute = (input: JsonObject, signal?: AbortSignal, toolCallId?: string) =>
    tool.execute({ script, ...input }, { signal, sessionId: workspace, userId: "fixture-operator", toolCallId } as ToolExecutionContext);
  const steps = async () => (await journal.list({ taskId: ORCHESTRATION_SCRIPT_JOURNAL_TASK_ID, epochId: RUN_A }))
    .filter((record) => record.stepKind === "activity");
  return { execute, steps, runs, approvalOwner: { sessionId: workspace, principalId: "user:fixture-operator" } };
}

describe("orchestration script lane adoption", () => {
  it.each([1, 3])("adopts the same lane without spending a second slot with maxAgents=%i", async (maxAgents) => {
    await loadOrchestrationScriptParser();
    const fake = fakeRuntime();
    const tool = toolFixture(fake.runtime);
    await expect(tool.execute({ waitMs: 250, maxAgents, maxConcurrency: 1 })).resolves.toMatchObject({ status: "paused", reason: "wait_elapsed", runId: RUN_A });
    expect(fake.tasks).toHaveLength(1);
    expect(fake.tasks[0]).toMatchObject({ status: "running", scriptLane: { runId: RUN_A, label: "review" } });
    expect(fake.cancels).toEqual([]);
    expect(await tool.steps()).toMatchObject([{ status: "started", stepId: fake.tasks[0]?.scriptLane?.stepId }]);

    const lookups = fake.lookupCount();
    const controller = new AbortController();
    const relaunched = tool.execute({ runId: RUN_A, maxAgents, maxConcurrency: 1 }, controller.signal);
    try {
      await Promise.race([relaunched, waitUntil(() => fake.lookupCount() > lookups, 2_000)]);
      fake.finish("bg-1", "done");
      await expect(relaunched).resolves.toMatchObject({
        status: "done", attempt: 2, result: "fixture answer", counts: { launched: 0, succeeded: 1, replayed: 0 }
      });
      expect(fake.starts).toHaveLength(1);
      expect(fake.tasks).toHaveLength(1);
      const steps = await tool.steps();
      expect(steps).toMatchObject([{
        status: "succeeded", stepId: fake.tasks[0]?.scriptLane?.stepId,
        metadata: { attempt: 1 }, result: { text: "fixture answer", laneTaskId: "bg-1" }
      }]);
    } finally {
      controller.abort();
      await relaunched;
      if (fake.tasks[0]?.status === "running") fake.finish("bg-1", "cancelled");
    }
  }, 15_000);

  it.each([1, 3])("enforces caps on a freshly approved resume with different args and maxAgents=%i", async (maxAgents) => {
    const fake = fakeRuntime();
    await loadOrchestrationScriptParser();
    const script = "return await agent(args.prompt);";
    const tool = toolFixture(fake.runtime, script);
    const limits = { maxConcurrency: 1, maxAgents };
    const args = { prompt: "second fixture" };
    await expect(tool.execute({ ...limits, args: { prompt: "first fixture" }, waitMs: 250 })).resolves.toMatchObject({ status: "paused", reason: "wait_elapsed" });
    expect(fake.tasks).toMatchObject([{ task: "first fixture", status: "running" }]);

    const resumeInput = { ...limits, args, runId: RUN_A };
    const card = buildOrchestrationScriptCard({ script, ...resumeInput }, { env: {} });
    if (!card.ok) throw new Error(card.reason);
    const approveResume = (callId: string) => recordOrchestrationScriptApproval(callId, card, tool.approvalOwner);
    approveResume("resume-at-concurrency-cap");
    try {
      await expect(tool.execute({ ...resumeInput, waitMs: 250 }, undefined, "resume-at-concurrency-cap")).resolves.toMatchObject({
        attempt: 2,
        ...(maxAgents === 1 ? { status: "failed", reason: "cap_exceeded:lanes" } : { status: "paused", reason: "wait_elapsed" })
      });
      expect(fake.starts).toHaveLength(1);
      expect(fake.cancels).toEqual([]);
      if (maxAgents === 1) return;
      approveResume("resume-with-capacity");
      const lookups = fake.lookupCount();
      const controller = new AbortController();
      const relaunched = tool.execute(resumeInput, controller.signal, "resume-with-capacity");
      try {
        await waitUntil(() => fake.lookupCount() > lookups, 2_000);
        expect(fake.starts).toHaveLength(1);
        fake.finish("bg-1", "done");
        await waitUntil(() => fake.starts.length === 2, 2_000);
        expect(fake.tasks[1]).toMatchObject({ task: args.prompt, status: "running" });
        fake.finish("bg-2", "done");
        await expect(relaunched).resolves.toMatchObject({ attempt: 3, status: "done", result: "fixture answer" });
      } finally {
        controller.abort();
        await relaunched;
      }
    } finally {
      for (const task of fake.tasks) if (task.status === "running") fake.finish(task.id, "cancelled");
    }
  }, 15_000);

  it("refuses a replacement at the total cap if the detached lane has failed", async () => {
    await loadOrchestrationScriptParser();
    const fake = fakeRuntime();
    const tool = toolFixture(fake.runtime);
    const limits = { maxAgents: 1, maxConcurrency: 1 };
    await expect(tool.execute({ ...limits, waitMs: 250 })).resolves.toMatchObject({ status: "paused", reason: "wait_elapsed" });
    fake.finish("bg-1", "failed");
    await expect(tool.execute({ ...limits, runId: RUN_A })).resolves.toMatchObject({ status: "failed", reason: "cap_exceeded:lanes" });
    expect(fake.starts).toHaveLength(1);
  }, 15_000);

  it("R3-AP-1-DETACHED-REASON: recovers the permission refusal from a detached lane while preserving the run cap", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let launches = 0;
    const launcher: OrchestrationLaneLauncher = {
      async launch() {
        return ++launches === 1 ? { status: "detached" } : { status: "succeeded", text: "answer" };
      },
      findPriorLane() {
        return {
          status: "refused_before_dispatch",
          get refusalReason() { return "script_not_approved" as const; },
          async adopt() { throw new Error("Cannot adopt a refused lane"); }
        };
      }
    };
    const tool = createOrchestrationScriptTool({
      permissionMode: () => "full-access", getSubagents: () => TEST_ROSTER, getLauncher: () => launcher,
      openJournal: () => journal, runs: createOrchestrationRunRegistry(), newRunId: () => RUN_A,
      host: createInlineInterpreterHost(), env: {}
    });
    const input = { script: 'return await agent("Inspect fixture");', maxAgents: 1 };
    const context = { sessionId: "detached-fixture", userId: "operator", toolCallId: "first" } as ToolExecutionContext;
    expect(await tool.execute(input, context)).toMatchObject({ status: "paused", reason: "detached" });
    expect(await tool.execute({ ...input, runId: RUN_A }, { ...context, toolCallId: "retry" })).toMatchObject({ status: "done", result: "answer" });
    expect(await loadOrchestrationReplay(journal, RUN_A, { retryFailed: true })).toMatchObject({ journaledLanes: 1 });
    const deferred = (await journal.list()).find((row) => row.metadata?.laneStatus === "deferred");
    expect(deferred).toMatchObject({ error: "deferred: script_not_approved" });
  });

  it("cancels the adopted lane when the operator cancels the relaunched run", async () => {
    const fake = fakeRuntime();
    const tool = toolFixture(fake.runtime);
    await expect(tool.execute({ waitMs: 250 })).resolves.toMatchObject({ status: "paused", reason: "wait_elapsed" });
    const lookups = fake.lookupCount();
    const controller = new AbortController();
    const relaunched = tool.execute({ runId: RUN_A }, controller.signal);
    try {
      await waitUntil(() => fake.lookupCount() > lookups, 2_000);
      expect(tool.runs.cancel(RUN_A)).toBe(true);
      await expect(relaunched).resolves.toMatchObject({ status: "paused", reason: "cancelled" });
      expect(fake.cancels).toEqual(["bg-1"]);
      expect(fake.tasks).toMatchObject([{ id: "bg-1", status: "cancelled" }]);
      expect(fake.starts).toHaveLength(1);
      expect((await tool.steps()).filter((step) => step.status !== "started")).toMatchObject([
        { status: "failed", metadata: { laneStatus: "cancelled", laneTaskId: "bg-1" } }
      ]);
    } finally {
      controller.abort();
      await relaunched;
      if (fake.tasks[0]?.status === "running") fake.finish("bg-1", "cancelled");
    }
  });

  it("uses a matching done lane without launching another", async () => {
    const fake = fakeRuntime();
    await fake.runtime.startBackgroundTaskFromTool({ agentId: request.agentId, task: request.prompt, scriptLane: ref });
    fake.finish("bg-1", "done");
    const signal = AbortSignal.timeout(250);
    const outcome = await createBackgroundLaneLauncher(fake.runtime, options).launch(request, signal);
    expect(outcome).toEqual({ status: "succeeded", text: "fixture answer", laneTaskId: "bg-1" });
    expect(fake.starts).toHaveLength(1);
    expect(fake.cancels).toEqual([]);
  });

  it.each(["failed", "cancelled", "stale"] as const)("starts a new lane instead of adopting a matching %s lane, so a relaunch retries the step", async (status) => {
    const fake = fakeRuntime();
    await fake.runtime.startBackgroundTaskFromTool({ agentId: request.agentId, task: request.prompt, scriptLane: ref });
    fake.finish("bg-1", status);
    const launched = createBackgroundLaneLauncher(fake.runtime, options).launch(request, new AbortController().signal);
    await vi.waitFor(() => expect(fake.starts).toHaveLength(2));
    fake.finish("bg-2", "done");
    await expect(launched).resolves.toMatchObject({ status: "succeeded", laneTaskId: "bg-2" });
    expect(fake.cancels).toEqual([]);
  });

  it("starts a new lane when the run or step differs", async () => {
    const fake = fakeRuntime();
    for (const scriptLane of [{ ...ref, runId: RUN_B }, { ...ref, stepId: `${ref.stepId}1` }]) {
      await fake.runtime.startBackgroundTaskFromTool({ agentId: request.agentId, task: request.prompt, scriptLane });
    }
    const launched = createBackgroundLaneLauncher(fake.runtime, options).launch(request, new AbortController().signal);
    expect(fake.starts).toHaveLength(3);
    fake.finish("bg-3", "done");
    await expect(launched).resolves.toMatchObject({ status: "succeeded", laneTaskId: "bg-3" });
  });

  it("persists and restores the script lane without setting task-tree origin and drops a protocol mismatch", async () => {
    const fixture = await createLaneFixture({ provider: new ScriptedProvider([() => ({ content: "fixture answer" })]) });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: request.agentId, task: request.prompt, scriptLane: ref });
    await settle(fixture.runtime);
    const [saved] = await fixture.durableTasks();
    expect(saved).toMatchObject({ status: "done", scriptLane: ref });
    expect(saved).not.toHaveProperty("origin");
    const sessionRecord = await fixture.durable();
    const resumed = await createLaneFixture({ provider: new ScriptedProvider([]), sessionStore: fixture.sessionStore, sessionRecord });
    expect(resumed.runtime.tasks[0]).toMatchObject({ status: "done", scriptLane: ref, result: "fixture answer" });
    const mismatched = restoreBackgroundTaskRecords({
      ...sessionRecord,
      metadata: { backgroundTasks: [{ ...saved, scriptLane: { ...ref, protocol: "different/v0" } }] as unknown as JsonValue }
    });
    expect(mismatched).toHaveLength(1);
    expect(mismatched[0]).not.toHaveProperty("scriptLane");
  });

  it("refuses running and settled script lane follow-ups without changing the answer", async () => {
    let release: () => void = () => {};
    const provider = new ScriptedProvider([async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { content: "fixture answer" };
    }]);
    const fixture = await createLaneFixture({ provider });
    await fixture.runtime.startBackgroundTaskFromTool({ agentId: request.agentId, task: request.prompt, scriptLane: ref });
    const followUp = (source: "operator" | "chat-agent") =>
      fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "replace the answer", source });
    try {
      await waitUntil(() => provider.requests.length === 1);
      await expect(followUp("operator")).resolves.toEqual({ ok: false, id: "bg-1", reason: "script_lane", status: "running" });
    } finally {
      release();
      await settle(fixture.runtime);
    }
    const refusal = await followUp("chat-agent");
    expect(refusal).toEqual({ ok: false, id: "bg-1", reason: "script_lane", status: "done" });
    expect(formatBackgroundContinueReceipt(refusal, false)).toContain(
      "Not continued: bg-1 — script lanes answer a journaled step and cannot accept follow-ups (script_lane, status done)."
    );
    expect(fixture.runtime.tasks[0]?.result).toBe("fixture answer");
    expect(provider.requests).toHaveLength(1);
  });

  it("shows a safe script origin in /tasks and /task in text and JSON", async () => {
    const fake = fakeRuntime();
    await fake.runtime.startBackgroundTaskFromTool({ agentId: request.agentId, task: request.prompt, scriptLane: ref });
    const out: string[] = [];
    const commands = createBackgroundLaneSlashCommands({
      io: { stdout: { write(value: string) { out.push(value); return true; } } as NodeJS.WritableStream },
      json: false,
      getBackgroundTasks: fake.runtime.getBackgroundTasks,
      waitForRunningBackgroundTasks: async () => {},
      startBackgroundTask: async () => {},
      resumeBackgroundTask: async () => "",
      cancelBackgroundTask: async () => "",
      routeMergeTask: (id) => ({ id })
    });
    const run = async (name: string, line: string) => {
      out.length = 0;
      const command = commands.find((candidate) => candidate.name === name);
      if (command === undefined) throw new Error(`missing command ${name}`);
      await command.run(line, { pendingTurnInput: undefined });
      return out.join("");
    };
    for (const [name, line] of [["/tasks", "/tasks"], ["/task", "/task bg-1"]] as const) {
      const text = await run(name, line);
      expect(text).toContain(`script ${RUN_A} step ${ref.stepId.slice(0, 12)}`);
      expect(text).toContain("notes‹U+001B›[2J‹U+202E›‹U+000A›for review");
      expect(text).not.toMatch(/[\u001b\u202e]/u);
    }
    const listJson = await run("/tasks", "/tasks --json");
    const taskJson = await run("/task", "/task bg-1 --json");
    expect(listJson).not.toMatch(/[\u001b\u202e]/u);
    expect(taskJson).not.toMatch(/[\u001b\u202e]/u);
    expect(JSON.parse(listJson)).toMatchObject({ tasks: [{ scriptLane: ref }] });
    expect(JSON.parse(taskJson)).toMatchObject({ task: { scriptLane: ref } });
  });
});

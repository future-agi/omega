import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ManagedMemoryError } from "@omega/memory";
import type { MemoryStore } from "@omega/memory/stores";
import { memoryTools } from "./memory-tools.js";
import type { ToolExecutionContext } from "./types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createArtifactFs } from "./harness-os-artifact-fs.js";
import { createCommandPlanExecutor } from "./harness-os/managed/executor.js";
import { MODEL_PLAN_FROM_TEXT_METADATA_KEY, createModelPlanExecutor, createModelPlanner } from "./harness-os-model-planner.js";
import { createLocalSandboxProvider } from "./harness-os/sandbox/local-provider.js";
import type { ManagedMemoryAppend, ManagedTaskExecutionContext, ManagedVerifyInput, TaskStepResult } from "./harness-os/managed/types.js";
import type { MemoryEvent } from "./harness-os-memory-event-log.js";

// Compatibility contract for hosts that already install the disabled managed-memory gate.
const memoryOff = () => new ManagedMemoryError("MMS_ACCESS_DENIED", "Managed memory for Console agents is off at launch");
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function fixture(options: { memoryEnabled?: boolean; error?: Error; failAt?: number } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-memory-optional-"));
  roots.push(root);
  const sandbox = createLocalSandboxProvider({ baseDir: path.join(root, "workspaces") });
  const workspace = await sandbox.createWorkspace({ label: "memory-optional" });
  const committed: TaskStepResult[] = [];
  const events: ManagedMemoryAppend[] = [];
  let attempts = 0;
  const appendMemory = vi.fn((input: ManagedMemoryAppend) => {
    attempts++;
    if (options.error !== undefined && (options.failAt === undefined || options.failAt === attempts)) throw options.error;
    events.push(input);
    return { id: `m${events.length}` } as MemoryEvent;
  });
  const steps = [0, 1].map((index) => ({
    command: process.execPath,
    args: ["-e", `require('node:fs').writeFileSync('result-${index}.txt', 'fixture-${index}')`],
    expectArtifact: `result-${index}.txt`, costUsd: 0.25, tokens: 3
  }));
  const task = { id: "task-memory", input: { kind: "command-plan", steps }, cursor: 0, stepResults: committed, spend: { costUsd: 0, tokens: 0 } };
  const ctx = {
    task,
    spec: { id: "agent-memory", purpose: "fixture", allowedTools: [], sandboxPolicy: { kind: "local" } },
    workspace, sandbox, artifacts: createArtifactFs({ root: path.join(root, "artifacts") }),
    ...(options.memoryEnabled !== undefined ? { memoryEnabled: options.memoryEnabled } : {}),
    appendMemory,
    recallMemory: async () => { throw memoryOff(); },
    verify: async (input: ManagedVerifyInput) => {
      execFileSync(input.command[0]!, input.command.slice(1), { stdio: "ignore" });
      return { id: input.subjectId, status: "passed" };
    },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async (step: TaskStepResult) => {
      expect(step.index).toBe(task.cursor);
      // Persist before publishing cursor/spend, then read this log independently in the assertions.
      appendFileSync(path.join(root, "steps.jsonl"), JSON.stringify(step) + "\n");
      committed.push(step);
      task.cursor++;
      task.spend.costUsd += step.spend.costUsd;
      task.spend.tokens += step.spend.tokens;
    }
  } as unknown as ManagedTaskExecutionContext;
  return { ctx, task, steps, committed, events, appendMemory, root };
}

async function assertCompleted(f: Awaited<ReturnType<typeof fixture>>, memoryEventIds: string[]) {
  const outcome = await createCommandPlanExecutor().executeTask(f.ctx);
  expect(outcome.kind).toBe("completed");
  if (outcome.kind !== "completed") throw new Error("command task did not complete");
  expect(outcome.result).toMatchObject({ status: "completed", receiptIds: ["task-memory:step-0", "task-memory:step-1"], memoryEventIds, spend: { costUsd: 0.5, tokens: 6 } });
  expect(f.task.cursor).toBe(2);
  expect(f.task.spend).toEqual({ costUsd: 0.5, tokens: 6 });
  const persisted = readFileSync(path.join(f.root, "steps.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(persisted).toEqual(f.committed);
  expect(persisted).toHaveLength(2);
  for (const [index, step] of f.committed.entries()) {
    expect(step).toMatchObject({ index, status: "passed", exitCode: 0, receiptId: `task-memory:step-${index}`, receiptStatus: "passed", spend: { costUsd: 0.25, tokens: 3 } });
    expect(step.artifactRefs).toHaveLength(1);
    expect(readFileSync(path.join(f.ctx.workspace.rootDir, `result-${index}.txt`), "utf8")).toBe(`fixture-${index}`);
  }
  expect(f.committed.flatMap((step) => step.memoryEventIds)).toEqual(memoryEventIds);
  // The committed cursor is resumable: no command, receipt or memory event is repeated.
  const again = await createCommandPlanExecutor().executeTask(f.ctx);
  expect(again).toEqual(outcome);
  expect(f.committed).toHaveLength(2);
}

describe("command execution with optional memory evidence", () => {
  it("commits receipts, spend and cursor when the host refuses memory as disabled", async () => {
    const f = await fixture({ error: memoryOff() });
    await assertCompleted(f, []);
    expect(f.events).toEqual([]);
  });

  it("does not call memory when the execution context explicitly disables it", async () => {
    const f = await fixture({ memoryEnabled: false, error: new Error("must not call memory") });
    await assertCompleted(f, []);
    expect(f.appendMemory).not.toHaveBeenCalled();
  });

  it("keeps successful memory events when memory turns off after execution starts", async () => {
    const f = await fixture({ error: memoryOff(), failAt: 2 });
    await assertCompleted(f, ["m1", "m2", "m3"]);
    expect(f.committed[0]!.memoryEventIds).toEqual(["m1"]);
    expect(f.committed[1]!.memoryEventIds).toEqual(["m2", "m3"]);
  });

  it.each([undefined, true])("preserves the exact existing memory-on events (enabled=%s)", async (memoryEnabled) => {
    const f = await fixture(memoryEnabled === undefined ? {} : { memoryEnabled });
    await assertCompleted(f, ["m1", "m2", "m3", "m4"]);
    expect(f.events).toEqual(f.steps.flatMap((step, index) => [
      { kind: "observe", text: `step ${index}: running ${[step.command, ...step.args].join(" ")}`, data: { taskId: "task-memory", stepIndex: index }, tags: ["managed-agent", "task-step"] },
      { kind: "observe", text: `step ${index}: passed`, data: { taskId: "task-memory", stepIndex: index, exitCode: 0, status: "passed" }, tags: ["managed-agent", "task-step", "passed"] }
    ]));
  });

  it.each([
    new Error("memory unavailable"),
    new Error("Managed memory for Console agents is off at launch"),
    Object.assign(new Error("Managed memory for Console agents is off at launch"), { name: "ManagedMemoryError", code: "MMS_ACCESS_DENIED" }),
    new ManagedMemoryError("MMS_ACCESS_DENIED", "grant revoked"),
    new ManagedMemoryError("MMS_SCOPE_MISMATCH", "Managed memory for Console agents is off at launch")
  ])("propagates other memory errors without committing: %s", async (error) => {
    const f = await fixture({ error });
    await expect(createCommandPlanExecutor().executeTask(f.ctx)).rejects.toBe(error);
    expect(f.committed).toEqual([]);
    expect(f.task.cursor).toBe(0);
    expect(f.task.spend).toEqual({ costUsd: 0, tokens: 0 });
  });

  it("propagates a memory failure after sandbox execution, as before", async () => {
    const error = new Error("memory persistence failed");
    const f = await fixture({ error, failAt: 2 });
    await expect(createCommandPlanExecutor().executeTask(f.ctx)).rejects.toBe(error);
    expect(f.committed).toEqual([]);
    expect(readFileSync(path.join(f.ctx.workspace.rootDir, "result-0.txt"), "utf8")).toBe("fixture-0");
  });

  it("runs a scripted model plan without optional provenance memory", async () => {
    const f = await fixture({ error: memoryOff() });
    const planner = createModelPlanner({ model: { id: "scripted", generate: async () => ({ text: JSON.stringify({ rationale: "fixture", steps: f.steps }) }) } });
    const ctx = { ...f.ctx, task: { ...f.ctx.task, metadata: { [MODEL_PLAN_FROM_TEXT_METADATA_KEY]: "Write fixture artifacts" } } };
    const outcome = await createModelPlanExecutor({ planner, inner: createCommandPlanExecutor() }).executeTask(ctx);
    expect(outcome.kind).toBe("completed");
    expect(f.committed).toHaveLength(2);
    expect(f.committed.map((step) => step.receiptStatus)).toEqual(["passed", "passed"]);
    expect(f.committed.flatMap((step) => step.memoryEventIds)).toEqual([]);
    expect(f.task.cursor).toBe(2);
    // The model-plan normalizer accepts costUsd, not model-declared per-command token usage.
    expect(f.task.spend).toEqual({ costUsd: 0.5, tokens: 0 });
  });

  it("never treats a failed durable step commit as optional memory evidence", async () => {
    const f = await fixture({ error: memoryOff() });
    const error = memoryOff();
    const ctx = { ...f.ctx, commitStep: async () => { throw error; } };
    await expect(createCommandPlanExecutor().executeTask(ctx)).rejects.toBe(error);
    expect(f.task.cursor).toBe(0);
    expect(f.committed).toEqual([]);
  });

  it("keeps actual memory tools refused when the host disables their reads and writes", async () => {
    const error = memoryOff();
    const f = await fixture({ memoryEnabled: false, error });
    await assertCompleted(f, []);
    const [remember, search] = memoryTools({ store: { search: () => f.ctx.recallMemory() } as unknown as MemoryStore });
    const context = {
      userId: "fixture-user", sessionId: "fixture-session",
      remember: async () => f.ctx.appendMemory({ kind: "observe", text: "explicit tool write" })
    } as unknown as ToolExecutionContext;
    await expect(remember.execute({ fact: "fixture fact" }, context)).rejects.toBe(error);
    await expect(search.execute({ query: "fixture" }, context)).rejects.toMatchObject({ code: "MMS_ACCESS_DENIED" });
  });

  it("leaves explicit managed-context reads and writes refused after ordinary execution", async () => {
    const error = memoryOff();
    const f = await fixture({ memoryEnabled: false, error });
    await assertCompleted(f, []);
    expect(() => f.ctx.appendMemory({ kind: "observe", text: "explicit memory write" })).toThrow(error);
    await expect(f.ctx.recallMemory({ q: "explicit memory read" })).rejects.toMatchObject({ code: "MMS_ACCESS_DENIED" });
  });
});

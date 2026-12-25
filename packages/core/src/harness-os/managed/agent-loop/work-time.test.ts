// perTask.maxWallMs limits the time a managed task works. Time in the queue, while paused, while waiting
// for an approval and while no server ran the task is given back; the time worked in between always counts.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelProvider } from "../../../types.js";
import { createManagedAgentSpec } from "../spec.js";
import type { ManagedTaskExecutionContext, ManagedTaskRecord, TaskStepResult } from "../types.js";
import { writeTranscriptCheckpoint } from "./checkpoint.js";
import { createAgentLoopExecutor } from "./executor.js";
import { createPerTaskDeadline } from "./work-time.js";

const HOUR = 3_600_000;
const LIMIT = 10_000;
const LIMIT_TEXT =
  "Task exceeded perTask.maxWallMs (10000 ms). It used up its time limit of 10 seconds. " +
  "To give it more time, raise maxWallMs in the agent's perTask budget.";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-work-time-"));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const totalFile = (): string => path.join(dir, ".omega", "agent-loop.work-time.v1.json");

const task = (
  createdAt: number,
  stepResults: Partial<TaskStepResult>[] = [],
  id = "task-1",
): ManagedTaskRecord =>
  ({
    id,
    createdAt: new Date(createdAt).toISOString(),
    stepResults,
  }) as unknown as ManagedTaskRecord;

describe("the working time of a managed task", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"],
    });
  });

  /** One drive that works for `workMs`, then stops cleanly or with its server; returns why it was stopped by the limit. */
  const drive = (
    record: ManagedTaskRecord,
    workMs: number,
    stop: "paused" | "killed" = "paused",
    limit = LIMIT,
  ): string | undefined => {
    const deadline = createPerTaskDeadline(undefined, limit, record, dir);
    vi.advanceTimersByTime(workMs);
    const reason = deadline.expiredReason();
    expect(deadline.signal!.aborted).toBe(reason !== undefined);
    if (stop === "killed") vi.clearAllTimers();
    else deadline.dispose();
    return reason;
  };

  it("does not count the queue or a pause, and keeps counting where it stopped", () => {
    const record = task(Date.now() - HOUR);
    expect(drive(record, 6_000)).toBeUndefined();
    vi.advanceTimersByTime(HOUR);
    expect(drive(record, 3_900)).toBeUndefined();
    vi.advanceTimersByTime(HOUR);
    expect(drive(record, 200)).toBe(LIMIT_TEXT);
    // A task that used its limit up stays stopped, until the limit is raised.
    expect(drive(record, 0)).toBe(LIMIT_TEXT);
    expect(drive(record, 1_000, "paused", 2 * LIMIT)).toBeUndefined();
  });

  it("does not count the time a server was off, and loses none of the time before it was killed", () => {
    const record = task(Date.now());
    expect(drive(record, 6_000, "killed")).toBeUndefined();
    vi.advanceTimersByTime(HOUR);
    expect(drive(record, 3_800, "killed")).toBeUndefined();
    vi.advanceTimersByTime(HOUR);
    expect(drive(record, 200)).toBe(LIMIT_TEXT);
  });

  it.each(["paused", "killed"] as const)(
    "gives no endless time to a task that is %s again and again",
    (stop) => {
      const record = task(Date.now());
      let worked = 0;
      while (drive(record, 30, stop) === undefined) {
        worked += 30;
        expect(worked).toBeLessThanOrEqual(LIMIT);
        vi.advanceTimersByTime(HOUR);
      }
    },
  );

  it("does not count a change of the system clock", () => {
    const deadline = createPerTaskDeadline(undefined, LIMIT, task(Date.now()), dir);
    vi.advanceTimersByTime(1_000);
    vi.setSystemTime(Date.now() + HOUR);
    deadline.dispose();
    expect(drive(task(Date.now()), 8_900)).toBeUndefined();
    expect(drive(task(Date.now()), 200)).toBe(LIMIT_TEXT);
  });

  it.each(["agent-loop.transcript.v1.json", "agent-loop.tools.v1.json"])(
    "continues a task an older Omega stopped: it worked until it last wrote %s",
    (name) => {
      const createdAt = Date.now() - HOUR;
      writeTranscriptCheckpoint(dir, [{ role: "user", content: "go" }], 1);
      utimesSync(
        path.join(dir, ".omega", "agent-loop.transcript.v1.json"),
        new Date(),
        new Date(createdAt + 1_000),
      );
      const file = path.join(dir, ".omega", name);
      writeFileSync(file, "{}");
      utimesSync(file, new Date(), new Date(createdAt + 7_000));
      expect(drive(task(createdAt), 2_900)).toBeUndefined();
      expect(drive(task(createdAt), 200)).toBe(LIMIT_TEXT);
    },
  );

  it("counts no more than the age of the task when an older Omega's file was written again later", () => {
    const createdAt = Date.now() - 1_000;
    writeTranscriptCheckpoint(dir, [{ role: "user", content: "go" }], 1);
    const file = path.join(dir, ".omega", "agent-loop.transcript.v1.json");
    utimesSync(file, new Date(), new Date(Date.now() + HOUR));
    expect(drive(task(createdAt), 8_900)).toBeUndefined();
    expect(drive(task(createdAt), 200)).toBe(LIMIT_TEXT);
  });

  it("knows only the finished steps of a stopped task without any saved file", () => {
    const record = task(Date.now() - HOUR, [{ durationMs: 4_000 }, { durationMs: 3_000 }]);
    expect(drive(record, 2_900)).toBeUndefined();
    expect(drive(record, 200)).toBe(LIMIT_TEXT);
  });

  it.each([undefined, null, Number.NaN, -HOUR, "long"])(
    "counts the time since the creation of the task when a finished step says it took %s",
    (durationMs) => {
      const steps = [{ durationMs: 1_000 }, { durationMs } as Partial<TaskStepResult>];
      const createdAt = Date.now() - 6_000;
      expect(drive(task(createdAt, steps), 3_900)).toBeUndefined();
      expect(JSON.parse(readFileSync(totalFile(), "utf8"))).toMatchObject({ workedMs: 9_900 });
      expect(drive(task(createdAt, steps), 200)).toBe(LIMIT_TEXT);
    },
  );

  it("stops a task at once when neither its steps nor its creation say how long it worked", () => {
    const record = { ...task(Date.now(), [{}]), createdAt: "unknown" };
    expect(drive(record, 0)).toBe(LIMIT_TEXT);
  });

  it("does not take the total of another task, or a damaged one", () => {
    expect(drive(task(Date.now(), [], "task-0"), 9_000)).toBeUndefined();
    expect(drive(task(Date.now()), 9_000)).toBeUndefined();
    const saved = JSON.parse(readFileSync(totalFile(), "utf8"));
    for (const damaged of [
      "{",
      ...[null, -HOUR].map((workedMs) => JSON.stringify({ ...saved, workedMs })),
    ]) {
      writeFileSync(totalFile(), damaged);
      expect(drive(task(Date.now()), 9_900)).toBeUndefined();
      expect(drive(task(Date.now()), 200)).toBe(LIMIT_TEXT);
    }
  });

  it("counts from the creation of the task when its working time cannot be saved", () => {
    writeFileSync(path.join(dir, ".omega"), "a file where the folder belongs");
    expect(drive(task(Date.now() - 9_000), 900)).toBeUndefined();
    expect(drive(task(Date.now() - 9_000), 1_100)).toBe(LIMIT_TEXT);
  });

  it.each([
    [60_000, "1 minute"],
    [90_000, "1 minute 30 seconds"],
    [119_900, "2 minutes"],
    [1_800_000, "30 minutes"],
    [500, "500 ms"],
  ])("says a limit of %i ms as %s", (limit, text) => {
    expect(drive(task(Date.now()), limit, "paused", limit)).toContain(
      `its time limit of ${text}. `,
    );
  });
});

describe("a managed drive under perTask.maxWallMs", () => {
  const context = (signal?: AbortSignal): ManagedTaskExecutionContext => {
    mkdirSync(path.join(dir, "workspace"), { recursive: true });
    const record = {
      ...task(Date.now() - HOUR),
      agentId: "agent-1",
      ownerAccountId: "account-1",
      title: "Work",
      status: "running",
      input: { kind: "agent-goal", goal: "Work." },
      lineage: {
        treeId: "tree-1",
        rootTaskId: "task-1",
        nodeId: "root",
        kind: "root",
        depth: 0,
        childOrdinal: 0,
        path: ["root"],
      },
      spend: { costUsd: 0, tokens: 0 },
    };
    return {
      task: record,
      spec: createManagedAgentSpec({
        id: "agent-1",
        name: "Agent",
        purpose: "Work.",
        accountId: "account-1",
        memoryScope: {
          protocol: "omega-memory-scope-ref/v0",
          id: "scope-1",
          scope: "process",
          agentId: "agent-1",
        },
        sandboxPolicy: { kind: "local" },
        approvalPolicy: { riskyActions: "deny" },
        budget: { perTask: { maxWallMs: 60_000 } },
      }),
      deployment: { processId: "process-1", version: 1 },
      workspace: {
        id: "workspace-1",
        rootDir: path.join(dir, "workspace"),
        providerId: "local",
        createdAt: record.createdAt,
      },
      hostStateDir: dir,
      sandbox: { kind: "local", supportsHostWorkspaceFilesystem: true },
      appendMemory: () => ({ id: "memory-1" }),
      recallMemory: async () => ({
        protocol: "omega-memory-pack/v0",
        packedAt: record.createdAt,
        tokenBudget: 1,
        tokensUsed: 0,
        items: [],
        dropped: [],
      }),
      requestApproval: async () => ({ status: "approved" }),
      commitStep: async () => {},
      recordModelAttempt: async () => "created",
      recordModelUsage: async () => "created",
      ...(signal !== undefined ? { signal } : {}),
    } as unknown as ManagedTaskExecutionContext;
  };
  const executor = (generate: ModelProvider["generate"]) =>
    createAgentLoopExecutor({
      provider: { id: "work-time-model", supports: ["text"], generate },
      buildTools: () => [],
    });

  it("finishes a task that was paused for longer than its limit", async () => {
    const pause = new AbortController();
    const paused = await executor(async () => {
      pause.abort(new Error("paused"));
      throw new Error("paused");
    }).executeTask(context(pause.signal));
    expect(paused.kind).toBe("canceled");
    // The total is kept with the host's state, where no command of the agent can change it.
    expect(existsSync(totalFile())).toBe(true);
    expect(existsSync(path.join(dir, "workspace", ".omega"))).toBe(false);
    const outcome = await executor(async () => ({
      content: "done",
      usage: { inputTokens: 1, outputTokens: 1 },
    })).executeTask(context());
    expect(outcome.kind).toBe("completed");
  });

  it("ends a task that works longer than its limit, and says so", async () => {
    const ctx = context();
    const outcome = await executor(async ({ signal }) => {
      await new Promise((resolve) => signal!.addEventListener("abort", resolve, { once: true }));
      throw new Error("fetch failed");
    }).executeTask({ ...ctx, spec: { ...ctx.spec, budget: { perTask: { maxWallMs: 50 } } } });
    expect(outcome).toMatchObject({
      kind: "failed",
      result: {
        failureCode: "budget_exceeded",
        failureReason:
          "Task exceeded perTask.maxWallMs (50 ms). It used up its time limit of 50 ms. " +
          "To give it more time, raise maxWallMs in the agent's perTask budget.",
      },
    });
  });

  it("stops counting when a drive is refused before it starts", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"],
    });
    const ctx = context();
    await expect(
      executor(async () => ({ content: "done" })).executeTask({
        ...ctx,
        spec: { ...ctx.spec, allowedSkills: ["missing"] },
      }),
    ).rejects.toThrow("no skill resolver is configured");
    expect(vi.getTimerCount()).toBe(0);
  });
});

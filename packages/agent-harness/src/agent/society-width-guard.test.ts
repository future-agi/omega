// How wide a harness society runs, on the shipped path with core's REAL runSociety (as in society-parallel.test.ts):
//   - members in a workspace the caller declares shared run one at a time whatever width is asked, members with a task
//     workdir run at the width asked (each part in a copy, society-member-dirs.test.ts), and the result says which ran;
//   - the result has one row per member run, taken from that member's own result;
//   - when members run at the same time, two parts of one member are two sessions, and the default roster tells the
//     planner that any member can do any kind of work.
// Only the model and the member runner are scripted. No test sleeps: each member's run is held open on a deferred
// promise (see holdingRunner). One test builds createHarnessAgent with a host sandbox (`sandboxFor`) instead: its
// members run through the harness's own runner, and only the model is scripted.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { LocalSandbox, runSociety, type ModelRequest, type SocietyCandidate } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, type SocietyConfig } from "./profiles.js";
import { DEFAULT_SOCIETY_CANDIDATES, runSocietyTask } from "./society.js";

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  // Core's own engine, called through a spy so a test can read the candidates the harness gives it.
  return { ...actual, runSociety: vi.fn((...args: Parameters<typeof actual.runSociety>) => actual.runSociety(...args)) };
});

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
// What each default capability says when members run at the same time.
const ANY_WORK = "Every member can do every kind of work; a member's role is a point of view, not a limit.";

// Two lanes with no dependency between them, owned by two members of the default roster: core puts them in one wave.
const GATHER = {
  id: "gather", objective: "List the date formats the log files use", role: "explore",
  owner: "harness:researcher", dependsOn: [], successCriterion: "every format listed"
};
const BUILD = {
  id: "build", objective: "Write parseDate for ISO 8601 and RFC 2822 dates", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "parseDate written"
};
const GOAL = "Support the date formats in our logs: list them and write parseDate";

// Two parts of one member: separate files, nothing between them.
const PARSE = {
  id: "parse", objective: "Write parseDate for ISO 8601 dates in src/parse.ts", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "parseDate written"
};
const FORMAT = {
  id: "format", objective: "Write formatDate for RFC 2822 output in src/format.ts", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "formatDate written"
};
const PARTS_GOAL = "Write parseDate in src/parse.ts and formatDate in src/format.ts";

/** The scripted planner. `seen` collects the text of every request the planner gets. */
function planner(subtasks: readonly object[], seen: string[] = []) {
  const plan = JSON.stringify({ mode: "society", rationale: "split the work into lanes", subtasks });
  return functionModel({
    id: "society-width-guard",
    respond: (request: ModelRequest) => {
      const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      if (!text.includes(SOCIETY_PLANNER)) return "ok";
      seen.push(text);
      return plan;
    }
  });
}

/** Event-loop turns a held run waits, under "when-idle", for another member to start beside it. */
const IDLE_TURNS = 10;

async function idle(): Promise<void> {
  for (let turn = 0; turn < IDLE_TURNS; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** What one subtask's fake member run reports, beyond its output. */
type RunShape = Partial<Pick<AgentTaskResult, "status" | "turns" | "usage" | "startedAtMs" | "endedAtMs">>;

/**
 * A member runner that records when each member's run starts and ends, and holds every run open on a deferred
 * promise until one of these releases it:
 *   - a second member's run is open beside it: every open run is released (the runs overlapped);
 *   - core's member deadline aborts the run's signal;
 *   - with "when-idle" only, the event loop has turned IDLE_TURNS times with no other member starting. Core starts
 *     the members of one wave in the same turn, so a member that has not started by then is waiting for this one to end.
 * `shape` sets what a subtask's run reports (status, turns, usage, times); unset, it completed in one turn.
 */
function holdingRunner(release: "together" | "when-idle", shape: Readonly<Record<string, RunShape>> = {}) {
  const events: string[] = [];
  const tasks: AgentTaskInput[] = [];
  const open = new Map<string, () => void>();
  let mostAtOnce = 0;
  const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
    const subtask = String(task.metadata?.["subtaskId"]);
    tasks.push(task);
    events.push(`start:${subtask}`);
    const released = new Promise<void>((resolve) => open.set(subtask, resolve));
    mostAtOnce = Math.max(mostAtOnce, open.size);
    if (open.size > 1) for (const releaseOne of open.values()) releaseOne();
    if (task.signal?.aborted === true) open.get(subtask)?.();
    task.signal?.addEventListener("abort", () => open.get(subtask)?.(), { once: true });
    if (release === "when-idle") void idle().then(() => open.get(subtask)?.());
    await released;
    open.delete(subtask);
    events.push(`end:${subtask}`);
    return {
      taskId: task.taskId, status: "completed", output: `${subtask} done`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1,
      ...shape[subtask]
    };
  };
  return { runner, events, tasks, mostAtOnce: (): number => mostAtOnce };
}

const memberOf = (tasks: readonly AgentTaskInput[]): Record<string, unknown> =>
  Object.fromEntries(tasks.map((task) => [String(task.metadata?.["subtaskId"]), task.metadata?.["societyMember"]]));

const sessionOf = (tasks: readonly AgentTaskInput[]): Record<string, unknown> =>
  Object.fromEntries(tasks.map((task) => [String(task.metadata?.["subtaskId"]), task.sessionId]));

/** A deadline only bounds a run that never overlaps: runs that overlap release each other before any timer fires. */
const TOGETHER: SocietyConfig = { maxConcurrentSubtasks: 3, maxWallClockMs: 60_000, perSubtaskMs: 2_000 };

describe("runSocietyTask: members that share a directory run one at a time, and the result says which width ran", () => {
  it("members with the task's workdir run at the width asked; a workdir core cannot copy runs its parts one after another", async () => {
    const probe = holdingRunner("when-idle");
    // The fake runner never touches the directory: only the society sees it. It does not exist, so core makes no copies.
    const result = await runSocietyTask(
      { taskId: "shared-workdir", goal: GOAL, workdir: "/nonexistent/shared" },
      { runner: probe.runner, provider: planner([GATHER, BUILD]), config: { maxConcurrentSubtasks: 3 } }
    );
    expect({ mostAtOnce: probe.mostAtOnce(), societyWidth: result.societyWidth })
      .toStrictEqual({ mostAtOnce: 1, societyWidth: { asked: 3, ran: 3 } });
    // Each part has a session of its own, as members at the same time do; there is no integrating run (the verifier-only default).
    expect(sessionOf(probe.tasks)).toStrictEqual({
      gather: "shared-workdir:harness:researcher:gather",
      build: "shared-workdir:harness:implementer:build"
    });
    expect(probe.events.map((event) => event.split(":")[0])).toEqual(["start", "end", "start", "end"]);
    expect(result.status).toBe("completed");
  });

  it("members whose workspace the caller declares shared run one after another at a width of 3, with no workdir", async () => {
    const probe = holdingRunner("when-idle");
    const result = await runSocietyTask(
      { taskId: "declared-shared", goal: GOAL },
      { runner: probe.runner, provider: planner([GATHER, BUILD]), config: { maxConcurrentSubtasks: 3 }, membersShareWorkspace: true }
    );
    expect({ mostAtOnce: probe.mostAtOnce(), societyWidth: result.societyWidth })
      .toStrictEqual({ mostAtOnce: 1, societyWidth: { asked: 3, ran: 1, reason: "sharedWorkdir" } });
    // The members ran one at a time, so each kept its one member session, as at a width of 1.
    expect(sessionOf(probe.tasks)).toStrictEqual({ gather: "declared-shared:harness:researcher", build: "declared-shared:harness:implementer" });
    expect(probe.events.map((event) => event.split(":")[0])).toEqual(["start", "end", "start", "end"]);
    expect(result.status).toBe("completed");
  });

  it("members that share no directory work at the same time at a width of 3, and the result says 3 ran", async () => {
    const probe = holdingRunner("together");
    const result = await runSocietyTask({ taskId: "no-shared-dir", goal: GOAL }, { runner: probe.runner, provider: planner([GATHER, BUILD]), config: TOGETHER });
    expect({ mostAtOnce: probe.mostAtOnce(), societyWidth: result.societyWidth })
      .toStrictEqual({ mostAtOnce: 2, societyWidth: { asked: 3, ran: 3 } });
    expect(result.status).toBe("completed");
  }, 20_000);

  it("with no width set, the result has no width, as before", async () => {
    const probe = holdingRunner("when-idle");
    const result = await runSocietyTask({ taskId: "width-unset", goal: GOAL }, { runner: probe.runner, provider: planner([GATHER, BUILD]), config: {} });
    expect(result).not.toHaveProperty("societyWidth");
    expect(probe.mostAtOnce()).toBe(1);
  });

  it("with a width of 1, the result says 1 was asked and 1 ran", async () => {
    const probe = holdingRunner("when-idle");
    const result = await runSocietyTask(
      { taskId: "width-one", goal: GOAL },
      { runner: probe.runner, provider: planner([GATHER, BUILD]), config: { maxConcurrentSubtasks: 1 } }
    );
    expect(result.societyWidth).toStrictEqual({ asked: 1, ran: 1 });
    expect(probe.mostAtOnce()).toBe(1);
  });
});

describe("createHarnessAgent: members in a sandbox the host supplies run one at a time", () => {
  it("a flat society with a sandboxFor and no workdir runs its members one at a time at a width of 3, and says why", async () => {
    // Each member's workdir goes under a root of this test's own in the repository's .omega/tmp (git ignores it).
    const scratchBase = fileURLToPath(new URL("../../../../.omega/tmp/", import.meta.url));
    mkdirSync(scratchBase, { recursive: true });
    const workdirRoot = mkdtempSync(join(scratchBase, "harness-width-"));
    try {
      // The host's sandbox, built as in society-temp-directory.test.ts. The task has no workdir, so only the host
      // sandbox (which may be one container) says the members share a workspace.
      const sandboxFor = (_task: unknown, root: string) => new LocalSandbox({ mode: "local", root, inheritEnv: true, tempDirectory: "shared" });
      const result = await createHarnessAgent({
        profile: { ...leanProfile(), society: { maxConcurrentSubtasks: 3 } },
        provider: planner([GATHER, BUILD]),
        sandboxFor,
        workdirRoot
      }).runTask({ taskId: "host-sandbox", goal: GOAL });
      expect(result.societyWidth).toStrictEqual({ asked: 3, ran: 1, reason: "sharedWorkdir" });
    } finally {
      rmSync(workdirRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("runSocietyTask: one row per member run", () => {
  it("lists each member run with its member, session, times, status, turns and usage from that member's own result", async () => {
    const probe = holdingRunner("together", {
      gather: { turns: 2, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, startedAtMs: 2_000, endedAtMs: 2_500 },
      build: { status: "budget_exhausted", turns: 5, usage: { inputTokens: 300, outputTokens: 60, totalTokens: 360 }, startedAtMs: 1_000, endedAtMs: 3_000 }
    });
    const result = await runSocietyTask({ taskId: "rows", goal: GOAL }, { runner: probe.runner, provider: planner([GATHER, BUILD]), config: TOGETHER });
    expect(probe.mostAtOnce()).toBe(2);
    // Ordered by start time: build started first.
    expect(result.societyMemberRuns).toStrictEqual([
      {
        subtaskId: "build", memberId: "harness:implementer", sessionId: "rows:harness:implementer:build",
        startedAtMs: 1_000, endedAtMs: 3_000, status: "budget_exhausted", turns: 5,
        usage: { inputTokens: 300, outputTokens: 60, totalTokens: 360 }
      },
      {
        subtaskId: "gather", memberId: "harness:researcher", sessionId: "rows:harness:researcher:gather",
        startedAtMs: 2_000, endedAtMs: 2_500, status: "completed", turns: 2,
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
      }
    ]);
  }, 20_000);

  it("orders runs that start at the same time by subtask id, and a run that reports no usage has none in its row", async () => {
    // Both runs report one start time, so their order is the subtask id's: build before gather, though the plan lists
    // gather first. Build's run reports no usage.
    const probe = holdingRunner("together", {
      gather: { turns: 2, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, startedAtMs: 1_000, endedAtMs: 2_000 },
      build: { turns: 3, startedAtMs: 1_000, endedAtMs: 1_500 }
    });
    const result = await runSocietyTask({ taskId: "ties", goal: GOAL }, { runner: probe.runner, provider: planner([GATHER, BUILD]), config: TOGETHER });
    expect(probe.mostAtOnce()).toBe(2);
    expect(result.societyMemberRuns).toStrictEqual([
      {
        subtaskId: "build", memberId: "harness:implementer", sessionId: "ties:harness:implementer:build",
        startedAtMs: 1_000, endedAtMs: 1_500, status: "completed", turns: 3
      },
      {
        subtaskId: "gather", memberId: "harness:researcher", sessionId: "ties:harness:researcher:gather",
        startedAtMs: 1_000, endedAtMs: 2_000, status: "completed", turns: 2,
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
      }
    ]);
  }, 20_000);
});

describe("runSocietyTask: one session per part when members run at the same time", () => {
  it("at a width of 2, the two parts of one member run in two sessions, each named for its part", async () => {
    const probe = holdingRunner("when-idle");
    // A roster of one: above a width of 1 core spreads the parts of a wave over the members not yet busy in it, so only
    // with a single member do both parts stay with one member and run at once.
    const onlyImplementer = DEFAULT_SOCIETY_CANDIDATES.filter((candidate) => candidate.id === "harness:implementer");
    expect(onlyImplementer).toHaveLength(1);
    const result = await runSocietyTask(
      { taskId: "one-member", goal: PARTS_GOAL },
      { runner: probe.runner, provider: planner([PARSE, FORMAT]), config: { maxConcurrentSubtasks: 2 }, candidates: onlyImplementer }
    );
    expect(result.status).toBe("completed");
    expect(memberOf(probe.tasks)).toEqual({ parse: "harness:implementer", format: "harness:implementer" });
    expect(sessionOf(probe.tasks)).toStrictEqual({
      parse: "one-member:harness:implementer:parse",
      format: "one-member:harness:implementer:format"
    });
  });

  it("with no width set, the two parts of one member run one after another in the member's one session, as before", async () => {
    const probe = holdingRunner("when-idle");
    const result = await runSocietyTask({ taskId: "one-member", goal: PARTS_GOAL }, { runner: probe.runner, provider: planner([PARSE, FORMAT]), config: {} });
    expect(result.status).toBe("completed");
    expect(probe.mostAtOnce()).toBe(1);
    expect(sessionOf(probe.tasks)).toStrictEqual({ parse: "one-member:harness:implementer", format: "one-member:harness:implementer" });
  });
});

describe("runSocietyTask: what the planner is told about the default roster", () => {
  /**
   * The candidates the harness gives core's runSociety in one society run, which core's planner is shown. Read from
   * runSociety's arguments, not from the planner's request: above a width of 1 core's planner adds its own sentence on
   * how a team splits its work, which is core's, not the roster's.
   */
  async function candidatesGiven(
    task: Pick<AgentTaskInput, "taskId" | "workdir">,
    config: SocietyConfig,
    candidates?: Parameters<typeof runSocietyTask>[1]["candidates"],
    subtasks: readonly object[] = [GATHER, BUILD]
  ): Promise<readonly SocietyCandidate[]> {
    vi.mocked(runSociety).mockClear();
    const seen: string[] = [];
    const probe = holdingRunner("when-idle");
    await runSocietyTask(
      { ...task, goal: GOAL },
      { runner: probe.runner, provider: planner(subtasks, seen), config, ...(candidates !== undefined ? { candidates } : {}) }
    );
    expect(seen.length).toBeGreaterThan(0);
    const calls = vi.mocked(runSociety).mock.calls;
    expect(calls).toHaveLength(1);
    return calls[0]![1];
  }

  it("each default role's capabilities say any member can do any kind of work only when members run at the same time", async () => {
    // At the same time: with no workdir, and with a task workdir (each part then works in a copy of its own).
    for (const together of [
      await candidatesGiven({ taskId: "roster-together" }, { maxConcurrentSubtasks: 3 }),
      await candidatesGiven({ taskId: "roster-shared", workdir: "/nonexistent/shared" }, { maxConcurrentSubtasks: 3 })
    ]) {
      expect(together.map(({ id, capabilities }) => ({ id, capabilities })))
        .toStrictEqual(DEFAULT_SOCIETY_CANDIDATES.map(({ id, capabilities }) => ({ id, capabilities: `${capabilities} ${ANY_WORK}` })));
    }

    // One at a time: with no width set, the default roster itself.
    for (const given of [
      await candidatesGiven({ taskId: "roster-unset" }, {})
    ]) {
      expect(given).toStrictEqual(DEFAULT_SOCIETY_CANDIDATES);
      for (const candidate of given) expect(candidate.capabilities).not.toContain(ANY_WORK);
    }

    // A caller's own candidates are passed as they are, at any width.
    const own = [
      { id: "unit:reader", name: "Reader", capabilities: "Reads the logs and lists what it finds." },
      { id: "unit:writer", name: "Writer", capabilities: "Writes code into the files it is given." },
      { id: "unit:checker", name: "Checker", capabilities: "Checks code against the listed formats." }
    ];
    const ownGiven = await candidatesGiven(
      { taskId: "roster-own" }, { maxConcurrentSubtasks: 3 }, own,
      [{ ...GATHER, owner: "unit:reader" }, { ...BUILD, owner: "unit:writer" }]
    );
    expect(ownGiven).toStrictEqual(own);
    for (const candidate of ownGiven) expect(candidate.capabilities).not.toContain(ANY_WORK);

    // The exported roster itself never changes.
    for (const candidate of DEFAULT_SOCIETY_CANDIDATES) expect(candidate.capabilities).not.toContain(ANY_WORK);
  });
});

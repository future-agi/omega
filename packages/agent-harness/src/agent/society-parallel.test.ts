// Society members working at the same time on the shipped harness path: a society's `maxConcurrentSubtasks`
// reaches core's REAL `runSociety` through `runSocietyTask` (society.test.ts mocks it; this file does not), so the
// members of one wave run together instead of one after another. Only the model and the member runner are
// scripted. No test sleeps: each member's run is held open on a deferred promise (see holdingRunner).

import { describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import type { SocietyConfig } from "./profiles.js";
import { runSocietyTask } from "./society.js";

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";

// The lanes the planner returns, each owned by a member of the harness's default roster. GATHER and BUILD depend on
// nothing, so core puts them in one wave; CHECK needs both.
const GATHER = {
  id: "gather", objective: "List the date formats the log files use", role: "explore",
  owner: "harness:researcher", dependsOn: [], successCriterion: "every format listed"
};
const BUILD = {
  id: "build", objective: "Write parseDate for ISO 8601 and RFC 2822 dates", role: "implement",
  owner: "harness:implementer", dependsOn: [], successCriterion: "parseDate written"
};
const CHECK = {
  id: "check", objective: "Review parseDate against the listed formats", role: "review",
  owner: "harness:critic", dependsOn: ["gather", "build"], successCriterion: "review written"
};
const GOAL = "Support the date formats in our logs: list them, write parseDate, and review it";

/** What each member hands back: distinct text, so the merged artifact and the review's goal can be checked. */
const OUTPUT: Readonly<Record<string, string>> = {
  gather: "FORMATS: ISO 8601 and RFC 2822 appear in the logs.",
  build: "PARSER: parseDate reads ISO 8601 and RFC 2822.",
  check: "REVIEW: parseDate covers both listed formats."
};

function planner(...subtasks: readonly object[]) {
  const plan = JSON.stringify({ mode: "society", rationale: "split the work into lanes", subtasks });
  return functionModel({
    id: "society-parallel",
    respond: (request: ModelRequest) => {
      const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      return text.includes(SOCIETY_PLANNER) ? plan : "ok";
    }
  });
}

/** Event-loop turns a held run waits, under "when-idle", for another member to start beside it. */
const IDLE_TURNS = 10;

async function idle(): Promise<void> {
  for (let turn = 0; turn < IDLE_TURNS; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * A member runner that records when each member's run starts and ends, and holds every run open on a deferred
 * promise until one of these releases it:
 *   - a second member's run is open beside it: every open run is released (the runs overlapped);
 *   - core's member deadline aborts the run's signal;
 *   - with "when-idle" only, the event loop has turned IDLE_TURNS times with no other member starting. Core starts
 *     the members of one wave in the same turn, so a member that has not started by then is waiting for this one to end.
 * "together" never releases on its own, so a passing overlap test cannot depend on how many turns the second member
 * takes to start; only a deadline (perSubtaskMs) ends a run that no one joins.
 */
function holdingRunner(release: "together" | "when-idle") {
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
      taskId: task.taskId, status: "completed", output: OUTPUT[subtask] ?? `${subtask} done`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1
    };
  };
  return { runner, events, tasks, mostAtOnce: (): number => mostAtOnce };
}

const memberOf = (tasks: readonly AgentTaskInput[]): Record<string, unknown> =>
  Object.fromEntries(tasks.map((task) => [String(task.metadata?.["subtaskId"]), task.metadata?.["societyMember"]]));

describe("runSocietyTask with core's real runSociety: members working at the same time", () => {
  // 32 is the cap, the one the chat's society lanes have (core's fan-out-limits.ts), and is taken.
  it.each([3, 32])("with maxConcurrentSubtasks %s, the members of one wave work at the same time", async (maxConcurrentSubtasks) => {
    const probe = holdingRunner("together");
    // A short member deadline only bounds a run that never overlaps (members one after another): the runs here
    // release each other as soon as both are open, so no timer fires when they do overlap.
    const config: SocietyConfig = { maxConcurrentSubtasks, maxWallClockMs: 60_000, perSubtaskMs: 2_000 };
    const result = await runSocietyTask({ taskId: "together", goal: GOAL }, { runner: probe.runner, provider: planner(GATHER, BUILD), config });
    // Both members started before either ended.
    expect(probe.events.slice(0, 2).sort()).toEqual(["start:build", "start:gather"]);
    expect(probe.mostAtOnce()).toBe(2);
    expect(memberOf(probe.tasks)).toEqual({ gather: "harness:researcher", build: "harness:implementer" });
    expect(result.status).toBe("completed");
    expect(result.output).toContain(OUTPUT.gather);
    expect(result.output).toContain(OUTPUT.build);
  }, 20_000);

  const oneAtATime: ReadonlyArray<readonly [string, SocietyConfig]> = [["unset", {}], ["1", { maxConcurrentSubtasks: 1 }]];
  it.each(oneAtATime)("with maxConcurrentSubtasks %s, members run one after another, as before", async (_label, config) => {
    const probe = holdingRunner("when-idle");
    const result = await runSocietyTask({ taskId: "one-by-one", goal: GOAL }, { runner: probe.runner, provider: planner(GATHER, BUILD), config });
    expect(probe.mostAtOnce()).toBe(1);
    expect(probe.events.map((event) => event.split(":")[0])).toEqual(["start", "end", "start", "end"]);
    expect(memberOf(probe.tasks)).toEqual({ gather: "harness:researcher", build: "harness:implementer" });
    expect(result.status).toBe("completed");
  });

  it("a team finishes a task together", async () => {
    const probe = holdingRunner("when-idle");
    const result = await runSocietyTask(
      { taskId: "team", goal: GOAL },
      { runner: probe.runner, provider: planner(GATHER, BUILD, CHECK), config: { maxConcurrentSubtasks: 3 } }
    );
    expect(result.status).toBe("completed");
    expect((result.transcriptRef as { society: { status: string } }).society.status).toBe("completed");
    // Every subtask's member ran: three members, each once.
    expect(probe.tasks).toHaveLength(3);
    expect(memberOf(probe.tasks)).toEqual({ gather: "harness:researcher", build: "harness:implementer", check: "harness:critic" });
    expect(result.turns).toBe(3);
    // The review started only after both pieces of work it depends on had ended, and its goal carries both.
    const at = (event: string): number => probe.events.indexOf(event);
    expect(at("start:check")).toBeGreaterThan(at("end:gather"));
    expect(at("start:check")).toBeGreaterThan(at("end:build"));
    const review = probe.tasks.find((task) => task.metadata?.["subtaskId"] === "check");
    expect(review?.goal).toContain(OUTPUT.gather);
    expect(review?.goal).toContain(OUTPUT.build);
    // The merged artifact is the team's: it holds every member's work.
    for (const output of Object.values(OUTPUT)) expect(result.output).toContain(output);
  });

  // At most 32 members at the same time, as on the chat path: anything that is not a whole number from 1 to 32 is
  // refused, and the error says the range (core's resolveFanOutConcurrency, which the chat's lanes use).
  it.each([0, -1, 1.5, Number.NaN, 33, Number.POSITIVE_INFINITY])("a maxConcurrentSubtasks of %s is refused with a RangeError that says 1 to 32, before the society plans or any member runs", async (value) => {
    const model = planner(GATHER, BUILD);
    const probe = holdingRunner("when-idle");
    const error = await runSocietyTask(
      { taskId: "refused", goal: GOAL },
      { runner: probe.runner, provider: model, config: { maxConcurrentSubtasks: value } }
    ).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe(`maxConcurrentSubtasks must be an integer between 1 and 32, got ${String(value)}.`);
    expect(model.calls).toBe(0);
    expect(probe.events).toEqual([]);
  });
});

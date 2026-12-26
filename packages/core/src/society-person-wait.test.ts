/**
 * The time limits of a society's members and of the team stand still while a member waits for a person (work-clock.ts).
 * Real `runSociety` and `runSocietyTree`, real timers, and a member that asks the way @omega/cli's approval cards do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { runSocietyTree } from "./society-tree.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import { settlesInTime, WorkClock, type SocietyClocks } from "./work-clock.js";

const clocks = (globalThis as { [key: symbol]: unknown })[
  Symbol.for("omega.society.clocks")
] as SocietyClocks;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** A question that a person answers after `ms`. */
const asked = async (ms: number) => {
  const answered = clocks.asksPerson();
  await sleep(ms);
  answered();
};
const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "a", name: "A", capabilities: "research gather information explore planning" },
  { id: "b", name: "B", capabilities: "test verify review critique validate" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "critic", description: "test verify validate", required: true },
];
type Worker = NonNullable<SocietyRuntimeOptions["workerExecutor"]>;
const optionsFor = (
  work: Worker,
  limits: { maxWallClockMs: number; perSubtaskMs: number },
): SocietyRuntimeOptions => ({
  roles: ROLES,
  emergenceProvider: createMockEmergenceProvider(),
  decompositionProvider: createMockDecompositionProvider([
    {
      id: "one",
      objective: "Explore and gather information",
      role: "explore",
      dependsOn: [],
      successCriterion: "gathered",
    },
    {
      id: "two",
      objective: "Test the implementation",
      role: "test",
      dependsOn: [],
      successCriterion: "tested",
    },
  ]),
  decompositionAuthority: "fixed",
  maxConcurrentSubtasks: 2,
  workerExecutor: work,
  termination: { maxRounds: 10, maxMessages: 100, maxStallRounds: 3, ...limits },
});
async function team(
  work: Worker,
  limits: { maxWallClockMs: number; perSubtaskMs: number },
  signal?: AbortSignal,
) {
  const began = Date.now();
  const result = await runSociety(
    "Explore and test",
    CANDIDATES,
    { societyId: "person-wait", tenantId: "t" },
    { ...optionsFor(work, limits), ...(signal !== undefined ? { signal } : {}) },
  );
  return { result, tookMs: Date.now() - began };
}

describe("a member that waits for a person", { timeout: 20_000 }, () => {
  it("is not ended by its own limit, and finishes after the answer", async () => {
    const { result } = await team(
      async ({ subtaskId }) => {
        await asked(1_600);
        return `artifact[${subtaskId}]`;
      },
      { maxWallClockMs: 30_000, perSubtaskMs: 1_000 },
    );
    expect(result.status).toBe("completed");
    expect(result.terminatedBy).toBeUndefined();
  });

  it("has the rest of its time after the answer, no more", async () => {
    let answeredAt = 0,
      endedAt = 0;
    const { result } = await team(
      async ({ subtaskId, signal }) => {
        if (subtaskId === "two") return "artifact[two]";
        await asked(1_600);
        answeredAt = Date.now();
        await new Promise<void>((resolve) =>
          signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        endedAt = Date.now();
        throw new Error("stopped");
      },
      { maxWallClockMs: 30_000, perSubtaskMs: 1_000 },
    );
    expect(result.status).not.toBe("completed");
    expect(endedAt - answeredAt).toBeGreaterThan(500);
    expect(endedAt - answeredAt).toBeLessThan(4_000);
  });

  it("does not lose time while its question waits behind another member's", async () => {
    let line: Promise<void> = Promise.resolve();
    const { result } = await team(
      async ({ subtaskId }) => {
        const answered = clocks.asksPerson();
        line = line.then(() => sleep(1_200));
        await line;
        answered();
        return `artifact[${subtaskId}]`;
      },
      { maxWallClockMs: 30_000, perSubtaskMs: 1_000 },
    );
    expect(result.status).toBe("completed");
  });

  it("stops at once when the run is stopped while its question is open", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("Esc")), 300);
    const began = Date.now();
    await expect(
      team(
        async ({ signal }) => {
          const answered = clocks.asksPerson();
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          answered();
          throw new Error("stopped");
        },
        { maxWallClockMs: 30_000, perSubtaskMs: 200 },
        stop.signal,
      ),
    ).rejects.toThrow("Esc");
    expect(Date.now() - began).toBeLessThan(3_000);
  });
});

describe("the team's limit", { timeout: 20_000 }, () => {
  it("stands still while every member at work waits for a person", async () => {
    const { result } = await team(
      async ({ subtaskId }) => {
        await asked(1_600);
        return `artifact[${subtaskId}]`;
      },
      { maxWallClockMs: 1_000, perSubtaskMs: 60_000 },
    );
    expect(result.status).toBe("completed");
    expect(result.terminatedBy).toBeUndefined();
  });

  it("runs while one member waits and another works", async () => {
    const { result, tookMs } = await team(
      async ({ subtaskId, signal }) => {
        const answered = subtaskId === "one" ? clocks.asksPerson() : undefined;
        await new Promise<void>((resolve) =>
          signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        answered?.();
        throw new Error("stopped");
      },
      { maxWallClockMs: 1_000, perSubtaskMs: 60_000 },
    );
    expect(result.terminatedBy).toBe("maxWallClockMs:1000");
    expect(tookMs).toBeLessThan(6_000);
  });

  it("ends a planning call that never answers, before any member works", async () => {
    const began = Date.now();
    const result = await runSociety(
      "Explore and test",
      CANDIDATES,
      { societyId: "person-wait", tenantId: "t" },
      {
        ...optionsFor(async () => "never reached", { maxWallClockMs: 1_000, perSubtaskMs: 500 }),
        decompositionProvider: {
          id: "hangs",
          supports: ["text"],
          generate: (request) =>
            new Promise((_, reject) =>
              request.signal?.addEventListener("abort", () => reject(request.signal?.reason), {
                once: true,
              }),
            ),
        },
      },
    );
    expect(result.status).not.toBe("completed");
    expect(result.terminatedBy).toBe("maxWallClockMs:1000");
    expect(Date.now() - began).toBeLessThan(6_000);
  });

  it("counts every second where the caller's total does", async () => {
    const { result, tookMs } = await clocks.countsEverything(() =>
      team(
        async ({ signal }) => {
          const answered = clocks.asksPerson();
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          answered();
          throw new Error("stopped");
        },
        { maxWallClockMs: 1_000, perSubtaskMs: 60_000 },
      ),
    );
    expect(result.terminatedBy).toBe("maxWallClockMs:1000");
    expect(tookMs).toBeLessThan(6_000);
  });

  it("stands still for a whole tree, and for the member that started an inner team", async () => {
    const inner = optionsFor(
      async ({ subtaskId }) => {
        await asked(1_800);
        return `inner[${subtaskId}]`;
      },
      { maxWallClockMs: 1_200, perSubtaskMs: 1_000 },
    );
    const outer = optionsFor(
      async ({ subtaskId }) => {
        if (subtaskId === "two") return "artifact[two]";
        const result = await runSociety(
          "Explore and test",
          CANDIDATES,
          { societyId: "inner", tenantId: "t" },
          inner,
        );
        return `${result.status}: ${subtaskId}`;
      },
      { maxWallClockMs: 30_000, perSubtaskMs: 1_000 },
    );
    const result = await runSocietyTree(
      {
        goal: "Explore and test",
        successCriteria: ["the parts are done"],
        budget: { steps: 10, depthRemaining: 0 },
      },
      CANDIDATES,
      { quorum: 1 },
      { runtimeOptions: outer, maxWallClockMs: 1_500 },
    );
    expect(result.rootResult.succeeded).toBe(true);
    expect(JSON.stringify(result.rootResult)).toContain("completed: one");
  });
});

describe("WorkClock", () => {
  it("ends the limits that end within 5 ms of one another in one turn", async () => {
    const clock = new WorkClock("team"),
      ended: string[] = [];
    let turns = 0;
    clock.after(40, () => {
      ended.push("first");
      queueMicrotask(() => {
        turns = ended.length;
      });
    });
    clock.after(43, () => ended.push("second"));
    clock.after(400, () => ended.push("third"));
    await sleep(120);
    expect(ended).toEqual(["first", "second"]);
    expect(turns).toBe(2);
    clock.stop();
    await sleep(350);
    expect(ended).toEqual(["first", "second"]);
  });

  it("goes on when a member starts to work, and stands again when that one is over", () => {
    let now = 1_000;
    const at = () => now;
    const team = new WorkClock("team", at);
    const [first, second] = team.run(
      () => [new WorkClock("member", at), new WorkClock("member", at)] as const,
    );
    const firstAnswered = first.asks();
    now += 10;
    expect([team.stoodMs(), first.stoodMs(), second.stoodMs()]).toEqual([0, 10, 0]);
    second.stop();
    now += 100;
    expect([team.stoodMs(), first.stoodMs()]).toEqual([100, 110]);
    const third = team.run(() => new WorkClock("member", at));
    now += 1_000;
    expect(team.stoodMs()).toBe(100);
    third.stop();
    firstAnswered();
    firstAnswered();
    now += 1_000;
    expect([team.stoodMs(), first.stoodMs()]).toEqual([100, 1_110]);
    first.stop();
    team.stop();
  });
});

describe("the time a member may work, over hours", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const SECOND = 1_000;
  /** A member of `team` with 20 s of its own; the team has 30 s, of which `spentMs` are gone. */
  function member(team: WorkClock, work: () => Promise<void>, spentMs = 0) {
    const clock = team.run(() => new WorkClock("member"));
    let end = "works";
    void settlesInTime(clock.run(work), [
      [clock, 20 * SECOND],
      [team, 30 * SECOND - spentMs],
    ]).then((inTime) => {
      end = inTime ? "done" : "ended";
      clock.stop();
    });
    return () => end;
  }
  const forGood = () => new Promise<void>(() => undefined);

  it("an hour of waiting does not count, and the rest of the time does", async () => {
    const team = new WorkClock("team");
    const is = member(team, async () => {
      await sleep(15 * SECOND);
      await asked(3_600 * SECOND);
      await forGood();
    });
    await vi.advanceTimersByTimeAsync(3_619 * SECOND);
    expect(is()).toBe("works");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(is()).toBe("ended");
    team.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the others go on while one waits, and whoever comes next has the rest of the team's time", async () => {
    const team = new WorkClock("team");
    const asks = member(team, () => asked(100 * SECOND));
    const works = member(team, forGood);
    await vi.advanceTimersByTimeAsync(20_100);
    expect([asks(), works()]).toEqual(["works", "ended"]);
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    const next = member(team, forGood, 20 * SECOND);
    await vi.advanceTimersByTimeAsync(9_800);
    expect([asks(), next()]).toEqual(["works", "works"]);
    await vi.advanceTimersByTimeAsync(400);
    expect([asks(), next()]).toEqual(["ended", "ended"]);
    team.stop();
  });

  it("a question outside of any team has no clock", async () => {
    const answered = clocks.asksPerson();
    answered();
    expect(vi.getTimerCount()).toBe(0);
  });
});

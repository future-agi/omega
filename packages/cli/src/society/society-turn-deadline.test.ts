// `omega chat`'s fixed-society turn has one total wall clock for roster preparation, members and synthesis:
// the caller's `maxWallClockMs`, else the society default for a run with a worker, 30 minutes. It used to be
// a hard-coded 60 s, which a slow roster call alone could spend (audit F-L07-12, verify item M1).
import { afterEach, expect, it, vi } from "vitest";
import type { ModelProvider } from "@omega/core";
import {
  OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV,
  resolveSocietyTurnMaxWallClockMs,
  runSocietyChatTurn,
  SOCIETY_PLAN_SUBSTITUTED_NOTE
} from "./society-turn.js";

afterEach(() => {
  vi.useRealTimers();
  delete process.env[OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV];
});

const THIRTY_MINUTES = 30 * 60_000;

it("bounds a stalled roster request at the society default, 30 minutes, and passes it the same cancellation signal", async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  const provider: ModelProvider = { id: "stalled-roster", supports: ["text"], generate: async (request) => {
    signal = request.signal;
    return new Promise<never>(() => {});
  } };
  const pending = runSocietyChatTurn({ text: "Inspect the release", provider });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(THIRTY_MINUTES - 60_000);
  const result = await pending;
  expect(signal?.aborted).toBe(true);
  expect(result.deliverable).toBe(false);
  expect(result.text).toContain(`maxWallClockMs:${THIRTY_MINUTES}`);
  expect(result.tree.totalAgents).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("runs the members after a 90-second roster call, past the old 60 s total", async () => {
  vi.useFakeTimers();
  const executed: string[] = [];
  const provider: ModelProvider = { id: "slow-roster", supports: ["text"], generate: async (request) => {
    if (request.agent.id === "society-roster-planner") {
      await new Promise((resolve) => setTimeout(resolve, 90_000));
      return { content: "researcher, reviewer" };
    }
    if ((request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner")) {
      return { content: JSON.stringify({ mode: "society", subtasks: [
        { id: "facts", objective: "List the release's changes", role: "explore", dependsOn: [], successCriterion: "changes listed" },
        { id: "check", objective: "Check each change against the notes", role: "review", dependsOn: ["facts"], successCriterion: "changes checked" }
      ], chainReason: "Each change is checked from the list, so the check waits for the list." }) };
    }
    return { content: "The release adds two features; both are in the notes." };
  } };
  const pending = runSocietyChatTurn({ text: "Inspect the release", provider, depth: 0,
    workerExecutor: async (input) => { executed.push(input.subtaskId); return `${input.subtaskId}: done`; },
  });
  await vi.advanceTimersByTimeAsync(91_000);
  const result = await pending;
  expect(executed).toEqual(["facts", "check"]);
  expect(result.text).not.toContain("maxWallClockMs");
  expect(result.deliverable).not.toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("uses the caller's maxWallClockMs as the total, and gives member work only the time left after the roster", async () => {
  vi.useFakeTimers();
  const startedAt = Date.now();
  let finishRoster!: () => void;
  const roster = new Promise<void>((resolve) => { finishRoster = resolve; });
  const memberSignals: AbortSignal[] = [];
  const provider: ModelProvider = { id: "slow-roster", supports: ["text"], generate: async (request) => {
    if (request.agent.id === "society-roster-planner") {
      await roster;
      return { content: "researcher, reviewer" };
    }
    return { content: "decomposition fallback" };
  } };
  const pending = runSocietyChatTurn({ text: "Inspect the release", provider, depth: 0, maxWallClockMs: 60_000,
    workerExecutor: async (input) => {
      if (input.signal !== undefined) memberSignals.push(input.signal);
      return new Promise<string>((resolve) => input.signal?.addEventListener("abort", () => resolve(""), { once: true }));
    },
  });
  await vi.advanceTimersByTimeAsync(40_000);
  finishRoster();
  await vi.advanceTimersByTimeAsync(0);
  expect(memberSignals.length).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(20_000);
  const result = await pending;
  expect(Date.now() - startedAt).toBe(60_000);
  expect(memberSignals.every((signal) => signal.aborted)).toBe(true);
  expect(result.deliverable).toBe(false);
  expect(result.text).toContain("maxWallClockMs:60000");
  expect(vi.getTimerCount()).toBe(0);
});

it("says so when the society's planner returned no usable plan", async () => {
  const provider: ModelProvider = { id: "no-plan", supports: ["text"], generate: async (request) => {
    if (request.agent.id === "society-roster-planner") return { content: "researcher, reviewer" };
    if ((request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner")) return { content: "no plan here" };
    return { content: "A short answer." };
  } };
  const turn = (plainNotes?: boolean) => runSocietyChatTurn({ text: "Inspect the release", provider, depth: 0,
    ...(plainNotes === undefined ? {} : { plainNotes }), workerExecutor: async (input) => `${input.subtaskId}: done`,
  });
  const result = await turn();
  expect(result.planSubstituted).toBe(true);
  // The fallback lanes finished, so the answer is a partial deliverable, with a note that says how it was made.
  expect(result.deliverable).not.toBe(false);
  // A script may look for these words; a person at a terminal reads the plain ones.
  expect(result.text).toContain("_Note: no usable plan came back for at least one team of this society, so that team ran the runtime's own fallback lanes, built from the request, instead of a plan._");
  expect(result.text.endsWith(SOCIETY_PLAN_SUBSTITUTED_NOTE)).toBe(true);
  expect(result.tree.final).toBe(result.text);
  const plain = await turn(true);
  expect(plain.text.endsWith("_Note: no usable plan came back for part of this work, so the team split your request in a standard way. Check that the answer covers all you asked for._")).toBe(true);
  expect(plain.text).not.toContain(SOCIETY_PLAN_SUBSTITUTED_NOTE);
  expect(plain.tree.final).toBe(plain.text);
});

it("takes the user's OMEGA_SOCIETY_MAX_WALL_CLOCK_MS as the total when the caller sets none", async () => {
  vi.useFakeTimers();
  process.env[OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV] = "90000";
  const provider: ModelProvider = { id: "stalled-roster", supports: ["text"], generate: async () => new Promise<never>(() => {}) };
  const startedAt = Date.now();
  const pending = runSocietyChatTurn({ text: "Inspect the release", provider });
  await vi.advanceTimersByTimeAsync(90_000);
  const result = await pending;
  expect(Date.now() - startedAt).toBe(90_000);
  expect(result.deliverable).toBe(false);
  expect(result.text).toContain("maxWallClockMs:90000");
  expect(vi.getTimerCount()).toBe(0);
});

it("reads OMEGA_SOCIETY_MAX_WALL_CLOCK_MS strictly: unset or empty is the default, anything but 1 to 2147483647 ms throws", async () => {
  expect(resolveSocietyTurnMaxWallClockMs({})).toBeUndefined();
  expect(resolveSocietyTurnMaxWallClockMs({ [OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV]: " " })).toBeUndefined();
  expect(resolveSocietyTurnMaxWallClockMs({ [OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV]: "600000" })).toBe(600_000);
  for (const bad of ["0", "-5", "1.5", "10m", "2147483648"]) {
    expect(() => resolveSocietyTurnMaxWallClockMs({ [OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV]: bad }))
      .toThrow(`OMEGA_SOCIETY_MAX_WALL_CLOCK_MS must be a whole number of milliseconds between 1 and 2147483647, got ${JSON.stringify(bad)}`);
  }
  process.env[OMEGA_SOCIETY_MAX_WALL_CLOCK_MS_ENV] = "soon";
  const provider: ModelProvider = { id: "unused", supports: ["text"], generate: async () => ({ content: "x" }) };
  await expect(runSocietyChatTurn({ text: "Inspect the release", provider })).rejects.toThrow(RangeError);
  // The caller's own maxWallClockMs wins, and the variable is then not read.
  await expect(runSocietyChatTurn({ text: "Inspect the release", provider, maxWallClockMs: 1 })).resolves.toBeDefined();
});

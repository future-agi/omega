/**
 * DEFECT B regression — every society loop is provably BOUNDED.
 *
 * The owner's chat sat at 32.8% CPU for 13m44s with ZERO established TCP connections: not waiting on a
 * model, spinning locally, and never returning a result. The mechanism was a deadline that degenerated
 * into an unbounded wait: `settleOrTimeout(executionSettled, perSubtaskMs)` fired, aborted the member,
 * and then did a bare `await executionSettled; await completionPromise;` — on the very operation it had
 * just tried to cancel. The chat's member runner dropped the AbortSignal, so the abort was a no-op and
 * the wait never ended.
 *
 * These tests use NO model calls: the worker executor is a plain promise that ignores its signal.
 */

import { describe, expect, it } from "vitest";
import {
  runSociety,
  createMockDecompositionProvider,
  type SocietyCandidate,
  type SocietyMemberEvent,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" },
];

const ONE_SUBTASK = createMockDecompositionProvider([
  { id: "subtask-1", objective: "Explore and gather information", role: "explore", dependsOn: [], successCriterion: "information gathered" },
]);

const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true },
];

describe("society termination is bounded even against a non-cooperative worker", () => {
  it("SETTLES when the worker ignores its abort signal and never resolves", async () => {
    const events: SocietyMemberEvent[] = [];
    let released: (() => void) | undefined;
    const neverSettles = new Promise<string>((resolve) => {
      // Deliberately ignores `input.signal` — exactly what the chat's fixed member runner used to do.
      released = () => resolve("late artifact nobody waited for");
    });

    const result = await runSociety(
      "Explore the problem",
      CANDIDATES,
      { societyId: "unbounded-worker-society" },
      {
        roles: ROLES,
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: ONE_SUBTASK,
        workerExecutor: async () => neverSettles,
        onMemberEvent: (event) => { events.push(event); },
        termination: { maxRounds: 4, maxMessages: 100, maxWallClockMs: 30_000, maxStallRounds: 2, perSubtaskMs: 50 },
      }
    );

    // 1. IT RETURNS. Before the bounded drain this await never completed and the run hung forever.
    expect(result).toBeDefined();
    // 2. It SAYS why it stopped rather than reporting silent success.
    expect(result.status).not.toBe("completed");
    // 3. The member row reaches a TERMINAL event, so the UI stops repainting a "running" agent at 12.5 Hz.
    const completed = events.filter((e) => e.kind === "member.completed");
    expect(completed.length, JSON.stringify(events.map((e) => e.kind))).toBeGreaterThan(0);
    expect(completed.some((e) => e.ok === false)).toBe(true);
    // 4. The abandonment is an honest receipt, not a hidden state.
    expect(completed.map((e) => (e as { summary?: string }).summary ?? "").join(" ")).toMatch(/timed out|abandoned|cancellation/i);

    released?.();
  }, 90_000);

  it("the STALL DETECTOR fires when every member returns nothing", async () => {
    // An empty artifact classifies as "degraded", and degraded used to count as progress — which reset
    // the stall counter every wave, so maxStallRounds could never trip.
    const result = await runSociety(
      "Explore the problem",
      CANDIDATES,
      { societyId: "empty-member-society" },
      {
        roles: ROLES,
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: ONE_SUBTASK,
        workerExecutor: async () => "",
        // maxStallRounds:1 — ONE wave in which nothing actually completed is already a stall. Before the
        // fix an empty (degraded) artifact counted as progress and reset the counter, so no number here
        // could ever make the detector fire.
        termination: { maxRounds: 50, maxMessages: 5000, maxWallClockMs: 30_000, maxStallRounds: 1, perSubtaskMs: 5_000 },
      }
    );

    expect(result.status).not.toBe("completed");
    expect(result.terminatedBy, "an all-empty society must terminate on the STALL detector, not churn to maxRounds")
      .toMatch(/maxStallRounds/);
  }, 60_000);

  it("a cooperative worker that honors the signal still settles fast and reports the timeout", async () => {
    const result = await runSociety(
      "Explore the problem",
      CANDIDATES,
      { societyId: "cooperative-worker-society" },
      {
        roles: ROLES,
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: ONE_SUBTASK,
        workerExecutor: async (input) => new Promise<string>((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => { reject(new Error("aborted by society")); });
        }),
        termination: { maxRounds: 4, maxMessages: 100, maxWallClockMs: 30_000, maxStallRounds: 2, perSubtaskMs: 50 },
      }
    );

    expect(result).toBeDefined();
    expect(result.status).not.toBe("completed");
  }, 60_000);
});

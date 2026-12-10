/**
 * Invalid input and counting guarantees of `runSociety`: bad options are refused before any model call, and
 * `maxPeerRounds` / debate settings do exactly the work they promise. No model runs.
 */

import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
];
const PLAN = [
  { id: "answer", objective: "What is six times seven?", role: "explore", dependsOn: [], successCriterion: "one number" },
  { id: "check", objective: "Check the number", role: "review", dependsOn: ["answer"], successCriterion: "checked" },
];

/** Options for a model-provider run: built WITHOUT a workerExecutor key (exactOptionalPropertyTypes forbids `undefined`). */
function providerOpts(workerProvider: ModelProvider, over: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  const { workerExecutor: _omit, ...rest } = opts();
  return { ...rest, workerProvider, ...over };
}

function opts(over: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerExecutor: async () => "42",
    ...over,
  };
}

describe("runSociety option validation", () => {
  it.each([
    ["maxPeerRounds", { maxPeerRounds: -1 }, /maxPeerRounds must be a non-negative integer/],
    ["maxPeerRounds", { maxPeerRounds: 1.5 }, /maxPeerRounds must be a non-negative integer/],
    ["maxPeerRounds", { maxPeerRounds: Number.NaN }, /maxPeerRounds must be a non-negative integer/],
    ["maxPeerRounds", { maxPeerRounds: Number.POSITIVE_INFINITY }, /maxPeerRounds must be a non-negative integer/],
    ["debateFanOut", { assignmentPolicy: "debate", debateFanOut: 0 }, /debateFanOut must be a positive integer/],
    ["debateRounds", { assignmentPolicy: "debate", debateRounds: 0 }, /debateRounds must be a positive integer/],
    ["debateRounds", { assignmentPolicy: "debate", debateRounds: 2.5 }, /debateRounds must be a positive integer/],
    ["maxConcurrentSubtasks", { maxConcurrentSubtasks: 0 }, /maxConcurrentSubtasks must be a positive integer/],
  ] as const)("refuses a bad %s before any member runs", async (_n, over, message) => {
    let ran = 0;
    await expect(runSociety("Answer", CANDIDATES, { societyId: "bad" }, opts({
      ...over, workerExecutor: async () => { ran += 1; return "x"; },
    } as Partial<SocietyRuntimeOptions>))).rejects.toThrow(message);
    expect(ran).toBe(0);
  });

  it("ignores debate sizing when the policy is not debate", async () => {
    const result = await runSociety("Answer", CANDIDATES, { societyId: "nodebate" }, opts({ debateFanOut: 0, maxPeerRounds: 0 }));
    expect(result.status).toBe("completed");
    expect(result.debates).toBeUndefined();
  });

  it("an already-aborted signal stops the run without running any member", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled up front"));
    let ran = 0;
    await expect(runSociety("Answer", CANDIDATES, { societyId: "pre-abort" }, opts({
      signal: controller.signal, workerExecutor: async () => { ran += 1; return "x"; },
    }))).rejects.toThrow(/cancelled up front/);
    expect(ran).toBe(0);
  });
});

function countingProvider(counter: { peer: number; work: number }): ModelProvider {
  return {
    id: "counting", supports: ["text"] as const,
    async generate(request) {
      const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      if (text.includes("validate my approach")) { counter.peer += 1; return { content: "fine" }; }
      counter.work += 1;
      return { content: "42" };
    },
  };
}

describe("maxPeerRounds does exactly the peer work it promises", () => {
  it.each([0, 1, 3])("maxPeerRounds %i makes rounds x subtasks peer calls", async (rounds) => {
    const counter = { peer: 0, work: 0 };
    const result = await runSociety("Answer", CANDIDATES, { societyId: `peers-${rounds}` }, providerOpts(countingProvider(counter), { maxPeerRounds: rounds }));
    expect(result.status).toBe("completed");
    expect(counter.peer).toBe(rounds * PLAN.length);
  });

  it("termination.maxMessages bounds peer work even when maxPeerRounds is huge", async () => {
    const run = async (maxMessages: number) => {
      const counter = { peer: 0, work: 0 };
      await runSociety("Answer", CANDIDATES, { societyId: `cap-${maxMessages}` }, providerOpts(countingProvider(counter), {
        maxPeerRounds: 50, termination: { maxMessages },
      }));
      return counter.peer;
    };
    const unbounded = await run(1000);
    expect(unbounded).toBe(50 * PLAN.length);
    const capped = await run(4);
    expect(capped).toBeLessThan(unbounded);
    expect(capped).toBeLessThanOrEqual(4);
  });

  it("a larger maxPeerRounds never changes the artifacts the subtasks produced", async () => {
    const run = async (rounds: number) => (await runSociety("Answer", CANDIDATES, { societyId: "same" }, providerOpts(countingProvider({ peer: 0, work: 0 }), { maxPeerRounds: rounds }))).mergedArtifact;
    expect(await run(3)).toBe(await run(0));
  });
});

describe("debate through the runtime", () => {
  it("a failing debater is recorded in the round and does not fail the subtask while others answer", async () => {
    const result = await runSociety("Answer", CANDIDATES, { societyId: "deb-fail" }, opts({
      assignmentPolicy: "debate", debateFanOut: 3, debateRounds: 2, maxPeerRounds: 0,
      workerExecutor: async ({ assignee, subtaskId, context }) => {
        if (subtaskId === "check") return "checked";
        if (assignee === context.debate?.debaters.at(-1)) throw new Error("last debater crashed");
        return "42";
      },
    }));
    expect(result.status).toBe("completed");
    const debate = result.debates!.find((d) => d.subtaskId === "answer")!;
    const failures = debate.rounds.flatMap((r) => r.answers).filter((a) => a.error !== undefined);
    expect(failures.length).toBeGreaterThan(0);
    expect(new Set(failures.map((a) => a.memberId)).size).toBe(1);
    expect(failures.every((a) => a.error === "last debater crashed" && a.memberId === debate.debaters.at(-1))).toBe(true);
    expect(debate.winner.answer).toBe("42");
  });

  it("every debater is blocked from winning when all of them fail, and the run does not complete", async () => {
    const result = await runSociety("Answer", CANDIDATES, { societyId: "deb-allfail" }, opts({
      assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 1, maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => { if (subtaskId === "check") return "checked"; throw new Error("nobody can"); },
    }));
    expect(result.status).not.toBe("completed");
    expect(result.debates?.find((d) => d.subtaskId === "answer")).toBeUndefined();
  });
});

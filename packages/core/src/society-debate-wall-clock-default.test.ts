/**
 * The default wall clock under `assignmentPolicy: "debate"`.
 *
 * A debate runs `debateFanOut x debateRounds` member calls for each subtask, one after another, inside the
 * subtask's `perSubtaskMs`. The 60-second default was sized for one call per subtask, so a 2x2 debate
 * followed by a skeptic wave on a real Gemini model (about 7-15 s a call) was cut at 60 s every time:
 * every-line L01, S5, Vertex 0/20 and the Gemini API 10/20 with `terminatedBy: "maxWallClockMs:60000"`.
 * With a worker the default is now at least 30 minutes and never cuts a planned subtask's `perSubtaskMs`;
 * the per-call debate scaling (60 s x debaters x rounds) is the default for placeholder members only.
 * These tests play that society with a scripted model that takes a fixed time per call, on fake timers,
 * so no test waits in real time.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyCandidate, type SocietyRuntimeOptions } from "./society-runtime.js";
import { runSocietyTree } from "./society-tree.js";
import { defaultSocietyMaxWallClockMs } from "./society-termination-defaults.js";
import type { ModelProvider } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "ana", name: "Ana", capabilities: "gathers facts" },
  { id: "bo", name: "Bo", capabilities: "gathers facts" },
  { id: "cy", name: "Cy", capabilities: "attacks claims and finds gaps" }
];
const ROLES = [
  { name: "researcher", description: "gathers facts", required: true },
  { name: "skeptic", description: "attacks claims and finds gaps", required: true }
];
// Two fact lanes in wave 1, then a skeptic that depends on both: the S5 plan.
const PLAN = [
  { id: "facts-a", objective: "State two facts about SQLite write concurrency.", role: "explore", dependsOn: [], successCriterion: "two facts" },
  { id: "facts-b", objective: "State two facts about PostgreSQL MVCC.", role: "explore", dependsOn: [], successCriterion: "two facts" },
  { id: "skeptic", objective: "Challenge the facts from facts-a and facts-b; name one caveat.", role: "review", dependsOn: ["facts-a", "facts-b"], successCriterion: "one caveat named" }
];

/** A model whose every call takes `callMs` of (fake) time and honours the abort signal. */
function slowModel(callMs: number): ModelProvider & { debateCalls: number } {
  const model = {
    id: "slow-scripted",
    supports: ["text"] as const,
    debateCalls: 0,
    async generate(request: Parameters<ModelProvider["generate"]>[0]) {
      // Count the debate's member calls; formation may make its own (role bids) through the same model.
      if (JSON.stringify(request.messages).includes("DEBATE ROUND")) model.debateCalls += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, callMs);
        request.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(request.signal!.reason); }, { once: true });
      });
      return { content: "Both engines serialise writers; a caveat is WAL mode." };
    }
  };
  return model;
}

async function runOnFakeTime(callMs: number, overrides: Partial<SocietyRuntimeOptions> = {}) {
  vi.useFakeTimers();
  const model = slowModel(callMs);
  const started = Date.now();
  const pending = runSociety("Compare SQLite and PostgreSQL concurrency, with a skeptical review", CANDIDATES, { societyId: "debate-wall" }, {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerProvider: model,
    maxPeerRounds: 0,
    assignmentPolicy: "debate",
    debateFanOut: 2,
    debateRounds: 2,
    ...overrides
  });
  void pending.catch(() => undefined);
  let settled = false;
  void pending.finally(() => { settled = true; }).catch(() => undefined);
  // Advance in 1-second steps so every awaited timer fires in order; 20 minutes of fake time is far past any cap.
  for (let step = 0; step < 1_200 && !settled; step++) await vi.advanceTimersByTimeAsync(1_000);
  const result = await pending;
  return { result, elapsedMs: Date.now() - started, calls: model.debateCalls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("runSociety default wall clock under debate", () => {
  it("a 2x2 debate plus a skeptic wave on a 10 s model completes under the default termination", async () => {
    // 4 sequential calls per subtask: wave 1 takes 40 s, the skeptic wave another 40 s. Past the old 60 s default.
    const { result, elapsedMs, calls } = await runOnFakeTime(10_000);
    expect(result.terminatedBy).toBeUndefined();
    expect(result.status).toBe("completed");
    expect((result.subtaskExecution ?? []).map((entry) => [entry.subtaskId, entry.state])).toEqual([
      ["facts-a", "done"], ["facts-b", "done"], ["skeptic", "done"]
    ]);
    expect(result.debates).toHaveLength(3);
    expect(calls).toBe(12);
    expect(elapsedMs).toBeGreaterThan(60_000);
  }, 30_000);

  it("with a worker the default no longer cuts the debate: 35 s calls (175 s a subtask, past the old 240 s total) complete", async () => {
    // 35 s a call, 5 calls a subtask (4 debate calls and SOC-B's grouping call on the workerProvider): wave 1 ends at
    // 175 s and the skeptic at 350 s; each subtask stays inside its 180 s.
    const { result, elapsedMs } = await runOnFakeTime(35_000);
    expect(result.terminatedBy).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(elapsedMs).toBeGreaterThanOrEqual(320_000);
  }, 30_000);

  it("the per-call debate default is for placeholder members: 60 s x debaters x rounds, debaters capped by the candidates", () => {
    expect(defaultSocietyMaxWallClockMs({ assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 2, candidateCount: 3 })).toBe(240_000);
    // debateFanOut 10 with 3 candidates debates 3 members: 60 s x 3 x 2 = 360 s.
    expect(defaultSocietyMaxWallClockMs({ assignmentPolicy: "debate", debateFanOut: 10, debateRounds: 2, candidateCount: 3 })).toBe(360_000);
    expect(defaultSocietyMaxWallClockMs({ candidateCount: 3 })).toBe(60_000);
    // With a worker, at least 30 minutes; a debate whose per-call total is larger keeps it.
    expect(defaultSocietyMaxWallClockMs({ assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 2, candidateCount: 3, hasWorker: true })).toBe(1_800_000);
    expect(defaultSocietyMaxWallClockMs({ assignmentPolicy: "debate", debateFanOut: 8, debateRounds: 6, candidateCount: 8, hasWorker: true })).toBe(2_880_000);
  });

  it("an explicit maxWallClockMs is honoured as given under debate", async () => {
    const { result, elapsedMs } = await runOnFakeTime(10_000, { termination: { maxWallClockMs: 60_000 } });
    expect(result.terminatedBy).toBe("maxWallClockMs:60000");
    expect(result.status).not.toBe("completed");
    expect(elapsedMs).toBeLessThan(80_000);
  }, 30_000);

  it("direct assignment with a worker no longer stops at 60 s", async () => {
    // One call per subtask at 40 s: wave 1 ends at 40 s and the skeptic at 80 s, past the old 60 s default.
    const { result, elapsedMs } = await runOnFakeTime(40_000, { assignmentPolicy: "direct" });
    expect(result.terminatedBy).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(elapsedMs).toBeGreaterThanOrEqual(80_000);
  }, 30_000);
});

describe("runSocietyTree whole-tree budget under debate", () => {
  it("defaults to 30 minutes with a worker, so a 2x2 debate of 40 s calls is not cut at 240 s", async () => {
    vi.useFakeTimers();
    const charter = { goal: "Compare SQLite and PostgreSQL concurrency", successCriteria: ["a skeptical comparison"], budget: { steps: 6, depthRemaining: 0 }, authorityScope: ["research"] };
    const pending = runSocietyTree(charter, CANDIDATES, { quorum: 1 }, {
      runtimeOptions: {
        roles: ROLES, decompositionProvider: createMockDecompositionProvider(PLAN), decompositionAuthority: "fixed", maxPeerRounds: 0,
        assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 2,
        // 40 s a member call: wave 1 ends at 160 s and the skeptic wave at 320 s, inside the 30-minute default.
        workerExecutor: (input) => new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => resolve("Both engines serialise writers."), 40_000);
          input.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(input.signal!.reason); }, { once: true });
        })
      }
    });
    void pending.catch(() => undefined);
    let settled = false;
    void pending.finally(() => { settled = true; }).catch(() => undefined);
    for (let step = 0; step < 1_200 && !settled; step++) await vi.advanceTimersByTimeAsync(1_000);
    const tree = await pending;
    expect(tree.rootResult.terminationReason).toBe("succeeded");
    expect(tree.terminationDiagnostics).toBeUndefined();
  }, 30_000);
});

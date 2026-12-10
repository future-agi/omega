/**
 * The default society wall clock never cuts the per-subtask default (audit F-L07-12), through the public SDK.
 *
 * With a worker (`workerProvider` or `workerExecutor`) and no `termination.maxWallClockMs`, `runSociety`'s
 * default is at least 30 minutes and never less than the time the plan needs at `perSubtaskMs` (the time before the
 * first dispatch, plus `perSubtaskMs` and the peer waits for each sequential slot). It used to be 60 s, so a
 * lane could never get the documented 180 s: the verify lane's v-f12 probe (three sequential 35 s lanes)
 * ended `partial` with `terminatedBy: "maxWallClockMs:60000"`. `runSocietyTree` defaults to at least 30 minutes with
 * a worker. When a default clock ends a run, a `termination-default` diagnostic says so.
 *
 * The members advance an injected clock, so no test waits in real time. Zero spend.
 */
import { describe, expect, it } from "vitest";

import {
  createCapabilityScorerProvider,
  createMockDecompositionProvider,
  runSociety,
  runSocietyTree,
  type SocietyCandidate
} from "./index.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "ana", name: "Ana", capabilities: "gathers facts" },
  { id: "cy", name: "Cy", capabilities: "checks claims" }
];
const THIRTY_MINUTES = 30 * 60_000;

/** A chain of `count` lanes, each depending on the one before, so they run one after another. */
function chain(count: number) {
  return createMockDecompositionProvider(Array.from({ length: count }, (_, index) => ({
    id: `s${index + 1}`,
    objective: `Step ${index + 1} of the chain`,
    role: "explore",
    dependsOn: index === 0 ? [] : [`s${index}`],
    successCriterion: `step ${index + 1} done`
  })));
}

/** A member that takes `laneMs` of injected time. */
function timedMembers(laneMs: number) {
  let now = 1_700_000_000_000;
  return {
    clock: () => now,
    workerExecutor: async ({ subtaskId }: { subtaskId: string }) => { now += laneMs; return `done ${subtaskId}`; }
  };
}

describe("runSociety default wall clock with a worker", () => {
  it("three sequential 35 s lanes complete under the default termination (verify probe v-f12)", async () => {
    const result = await runSociety("A three-step chain", CANDIDATES, { societyId: "v-f12" }, {
      decompositionProvider: chain(3),
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      ...timedMembers(35_000)
    });
    expect(result.terminatedBy).toBeUndefined();
    expect(result.status).toBe("completed");
    expect((result.subtaskExecution ?? []).map((lane) => lane.state)).toEqual(["done", "done", "done"]);
    expect(result.terminationDiagnostics).toBeUndefined();
  });

  it("covers a plan longer than 30 minutes at the per-subtask limit: twelve 170 s lanes complete", async () => {
    const result = await runSociety("A twelve-step chain", CANDIDATES, { societyId: "long-chain" }, {
      decompositionProvider: chain(12),
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      ...timedMembers(170_000)
    });
    expect(result.terminatedBy).toBeUndefined();
    expect(result.status).toBe("completed");
  });

  it("a default clock that ends a run says so with a termination-default diagnostic", async () => {
    // 700 s a lane overruns the per-subtask allowance on the injected clock, so the 30-minute floor ends the run.
    const result = await runSociety("A four-step chain", CANDIDATES, { societyId: "default-cut" }, {
      decompositionProvider: chain(4),
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      ...timedMembers(700_000)
    });
    expect(result.terminatedBy).toBe(`maxWallClockMs:${THIRTY_MINUTES}`);
    expect(result.terminationDiagnostics).toEqual([{
      code: "termination-default",
      guard: "maxWallClockMs",
      limitMs: THIRTY_MINUTES,
      message: `the default wall clock (maxWallClockMs ${THIRTY_MINUTES}) ended the run; set termination.maxWallClockMs to give it more time`
    }]);
  });

  it("an explicit maxWallClockMs is used as given and is not reported as a default", async () => {
    const result = await runSociety("A three-step chain", CANDIDATES, { societyId: "explicit-cut" }, {
      decompositionProvider: chain(3),
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      termination: { maxWallClockMs: 60_000 },
      ...timedMembers(35_000)
    });
    expect(result.terminatedBy).toBe("maxWallClockMs:60000");
    expect(result.terminationDiagnostics).toBeUndefined();
  });
});

describe("runSocietyTree default wall clock with a worker", () => {
  const charter = { goal: "A three-step chain", successCriteria: ["each step done"], budget: { steps: 10, depthRemaining: 0 }, authorityScope: ["execute"] };

  it("three sequential 35 s lanes complete under the tree's default budget", async () => {
    const members = timedMembers(35_000);
    const result = await runSocietyTree(charter, CANDIDATES, { societyId: "tree-v-f12" }, {
      clock: members.clock,
      runtimeOptions: {
        decompositionProvider: chain(3),
        emergenceProvider: createCapabilityScorerProvider(),
        maxPeerRounds: 0,
        clock: members.clock,
        workerExecutor: members.workerExecutor
      }
    });
    expect(result.rootResult.runResult.terminatedBy).toBeUndefined();
    expect(result.rootResult.succeeded).toBe(true);
    expect(result.terminationDiagnostics).toBeUndefined();
  });

  it("a default tree clock that ends the tree says so with a termination-default diagnostic", async () => {
    const members = timedMembers(700_000);
    const result = await runSocietyTree(charter, CANDIDATES, { societyId: "tree-default-cut" }, {
      clock: members.clock,
      runtimeOptions: {
        decompositionProvider: chain(4),
        emergenceProvider: createCapabilityScorerProvider(),
        maxPeerRounds: 0,
        clock: members.clock,
        workerExecutor: members.workerExecutor
      }
    });
    expect(result.rootResult.succeeded).toBe(false);
    expect(result.terminationDiagnostics).toEqual([expect.objectContaining({
      code: "termination-default", guard: "maxWallClockMs", limitMs: THIRTY_MINUTES
    })]);
  });
});

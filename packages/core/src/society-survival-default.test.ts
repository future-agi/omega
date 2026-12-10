// Survival pressure across waves is on by default: with no option set, the weakest at-risk member of a wave is culled
// into the revivable archive and one offspring of a fit member replaces it, so the roster never shrinks and at most one
// member is replaced per wave. `carryingCapacity` is optional (default: the roster size). `survivalPressure: false`
// turns it off; an explicit `carryingCapacity` behaves as before. Zero-spend: mock emergence, decomposition and worker.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyCandidate, type SocietyRuntimeOptions } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-high", name: "High", capabilities: "explore high survival engine" },
  { id: "agent-low", name: "Low", capabilities: "implement weak fragile path" },
  { id: "agent-support", name: "Support", capabilities: "test support validation" }
];

function ids() { let n = 0; return () => `survival-default-${++n}`; }

/** Runs three members for two waves; the members in `failing` fail every subtask. `reversed` seats them support, low, high. */
async function run(failing: readonly string[], learning: Partial<NonNullable<SocietyRuntimeOptions["societyLearning"]>> = {}, over: Partial<SocietyRuntimeOptions> = {}, reversed = false) {
  const decompositionProvider = createMockDecompositionProvider([
    { id: "explore-0", objective: "explore-0 first", role: "explore", dependsOn: [], successCriterion: "done" },
    { id: "implement-0", objective: "implement-0 first", role: "implement", dependsOn: [], successCriterion: "done" },
    { id: "test-0", objective: "test-0 first", role: "test", dependsOn: [], successCriterion: "done" },
    { id: "implement-1", objective: "implement-1 second", role: "implement", dependsOn: ["explore-0", "implement-0", "test-0"], successCriterion: "done" }
  ]);
  const workerProvider: ModelProvider = {
    id: "survival-default-worker", supports: ["text"] as const,
    async generate(request) {
      const agent = /You are agent ([^.]+)\./.exec(request.agent.instructions)?.[1] ?? "unknown";
      const subtask = /Complete subtask ([^:]+):/.exec(request.agent.instructions)?.[1] ?? "unknown";
      return { content: `${agent}:${subtask}:${failing.includes(agent) ? "failure" : "success"}` };
    }
  };
  let t = 1_700_000_000_000;
  const roles = [
    { name: "explore", description: "explore high survival engine", required: true },
    { name: "implement", description: "implement weak fragile path", required: true },
    { name: "test", description: "test support validation", required: true }
  ];
  return runSociety("Survive across waves", reversed ? [...CANDIDATES].reverse() : CANDIDATES, { societyId: "survival-default", tenantId: "test-tenant" }, {
    roles: reversed ? [...roles].reverse() : roles,
    emergenceProvider: createMockEmergenceProvider(), decompositionProvider, workerProvider,
    clock: () => t++, idGen: ids(), maxPeerRounds: 0,
    termination: { maxRounds: 10, maxMessages: 100, maxWallClockMs: 60_000, maxStallRounds: 3 },
    societyLearning: {
      minSampleSize: 1, applyRoleOptimization: false, applyToolNeed: false, applySpecialization: false,
      outcomeEvaluator: (input) => ({ taskType: input.subtask.role, succeeded: !failing.includes(input.memberId), cost: failing.includes(input.memberId) ? 1 : 0 }),
      ...learning
    },
    ...over
  } as SocietyRuntimeOptions);
}

/** The survival-pressure fingerprint: sha256 of the JSON, first 32 hex characters. */
const fp = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

const selections = (result: Awaited<ReturnType<typeof run>>) =>
  (result.societyEvolutionApplications ?? []).flatMap((application) => application.survivalSelectionApplied === undefined ? [] : [application.survivalSelectionApplied]);

describe("survival pressure is on by default", { timeout: 30_000 }, () => {
  it("with no option set, a failing member is culled into the archive and replaced by an offspring", async () => {
    const result = await run(["agent-low"]);
    const first = selections(result)[0];
    expect(first).toBeDefined();
    expect(first!.culled.map((culled) => culled.memberId)).toEqual(["agent-low"]);
    expect(first!.offspring).toHaveLength(1);
    expect(result.societySurvivalArchive?.find((entry) => entry.memberId === "agent-low")?.revivable).toBe(true);
  });

  it("with no option set, a roster whose members all succeed loses nobody", async () => {
    const result = await run([]);
    for (const selection of selections(result)) {
      expect(selection.culled).toEqual([]);
      expect(selection.offspring).toEqual([]);
    }
    expect(result.societySurvivalArchive ?? []).toEqual([]);
  });

  it("replaces at most one member per wave and never takes the roster below its size", async () => {
    const result = await run(["agent-low", "agent-support"]);
    const all = selections(result);
    expect(all.length).toBeGreaterThan(0);
    for (const selection of all) {
      expect(selection.culled.length).toBeLessThanOrEqual(1);
      expect(selection.offspring.length).toBeLessThanOrEqual(selection.culled.length);
      expect(selection.survivors.length + selection.offspring.length).toBeGreaterThanOrEqual(CANDIDATES.length);
      expect(selection.carryingCapacity).toBe(CANDIDATES.length);
    }
  });

  it("with two failing members seated ahead of the fit one, the offspring is copied from the fit member", async () => {
    const result = await run(["agent-low", "agent-support"], {}, {}, true);
    const first = selections(result)[0];
    expect(first).toBeDefined();
    expect(first!.culled).toHaveLength(1);
    expect(first!.offspring).toHaveLength(1);
    expect(first!.offspring[0]!.parentMemberId).toBe("agent-high");
    expect(first!.survivors[0]).toBe("agent-high");
  });

  it("the selection fingerprint and rollback ref describe the one culled member, not every at-risk member", async () => {
    const result = await run(["agent-low", "agent-support"], {}, {}, true);
    const first = selections(result)[0]!;
    expect(first.culled).toHaveLength(1);
    const culled = first.culled[0]!;
    expect(first.selectionRollbackRef).toBe(`revive-culled://${fp([culled.memberId])}`);
    expect(first.selectionFingerprint).toBe(fp({
      survivors: first.survivors,
      culled: [{ entityId: culled.memberId, kind: "society-member", fitness: culled.fitness, reason: "unfit" }]
    }));
    expect(culled.reviveRef).toBe(`${first.selectionRollbackRef}#${encodeURIComponent(culled.memberId)}`);
  });

  it("survivalPressure: false restores a society without survival selection", async () => {
    const result = await run(["agent-low"], { survivalPressure: false });
    expect(selections(result)).toEqual([]);
    expect(result.societySurvivalArchive).toBeUndefined();
  });

  it("enabled: false is the same opt-out", async () => {
    const result = await run(["agent-low"], { survivalPressure: { enabled: false } });
    expect(selections(result)).toEqual([]);
    expect(result.societySurvivalArchive).toBeUndefined();
  });

  it("societyLearning.enabled: false builds no survival state", async () => {
    const result = await run(["agent-low"], { enabled: false });
    expect(selections(result)).toEqual([]);
    expect(result.societySurvivalArchive).toBeUndefined();
  });

  it("an explicit carryingCapacity behaves as before: every at-risk member is culled", async () => {
    const result = await run(["agent-low", "agent-support"], {
      survivalPressure: { enabled: true, carryingCapacity: 3, selection: { atRiskBelow: 0.4, cullAtRisk: true } }
    });
    const first = selections(result)[0]!;
    expect(first.carryingCapacity).toBe(3);
    expect(first.culled.map((culled) => culled.memberId).sort()).toEqual(["agent-low", "agent-support"]);
  });
});

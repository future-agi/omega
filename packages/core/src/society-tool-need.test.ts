import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSociety, type SocietyLearningRuntimeOptions } from "./society-runtime.js";
import type { SocietyCandidate } from "./society-emergence.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "a", name: "A", capabilities: "research gather explore" },
  { id: "b", name: "B", capabilities: "implement write code" },
  { id: "c", name: "C", capabilities: "test verify review" }
];
const ROLES = [
  { name: "researcher", description: "research explore", required: true },
  { name: "implementer", description: "implement code", required: true },
  { name: "critic", description: "test review", required: true }
];

async function learn(learning: Omit<SocietyLearningRuntimeOptions, "enabled">) {
  const result = await runSociety("Find release attestation", CANDIDATES, { societyId: "tool-need" }, {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider([
      { id: "t1", objective: "identify the missing release capability", role: "explore", dependsOn: [], successCriterion: "gap named" },
      { id: "t2", objective: "write up the gap", role: "implement", dependsOn: ["t1"], successCriterion: "written" }
    ]),
    workerExecutor: async () => "gap evidence",
    maxPeerRounds: 0,
    societyLearning: {
      enabled: true,
      applyRoleOptimization: false,
      applySpecialization: false,
      capabilityGapOverride: { capability: "release-attestation", reason: "no member provides it" },
      ...learning
    }
  });
  const waves = result.societyEvolutionApplications ?? [];
  expect(waves.length).toBeGreaterThan(0); // every wave reports the need the same way
  return waves;
}
const once = <T>(rows: T[]): T[] => (new Set(rows.map((r) => JSON.stringify(r))).size === 1 ? [rows[0]!] : rows);

describe("society tool need is applied only when a tool exists and works", () => {
  it("without a realizer the need is recorded, never applied", async () => {
    const applied = await learn({});
    expect(applied.flatMap((a) => a.toolNeedApplied ?? [])).toEqual([]);
    expect(once(applied.flatMap((a) => a.toolNeedRecorded ?? []))).toEqual([{ capability: "release-attestation", reason: "no-realizer" }]);
  });

  it("a realizer that registers a working tool makes it applied, after the test call actually ran", async () => {
    const registry = new Map<string, (input: string) => string>();
    let testCalls = 0;
    const applied = await learn({
      realizeToolNeed: (proposal) => {
        registry.set(proposal.proposedName, (input) => `attested:${input}`);
        return {
          toolName: proposal.proposedName,
          testCall: () => {
            testCalls += 1;
            return registry.get(proposal.proposedName)!("probe") === "attested:probe";
          }
        };
      }
    });
    expect(testCalls).toBe(applied.length); // one test call per wave that applied it
    const mine = once(applied.flatMap((a) => a.toolNeedApplied ?? []));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.capability).toBe("release-attestation");
    expect(registry.has(mine[0]!.toolName)).toBe(true);
    expect(applied.flatMap((a) => a.toolNeedRecorded ?? [])).toEqual([]);
  });

  it("a registered tool whose test call throws or returns false is only recorded, with the reason", async () => {
    const throwing = await learn({ realizeToolNeed: (p) => ({ toolName: p.proposedName, testCall: () => { throw new Error("boom"); } }) });
    expect(throwing.flatMap((a) => a.toolNeedApplied ?? [])).toEqual([]);
    expect(once(throwing.flatMap((a) => a.toolNeedRecorded ?? []))).toEqual([{ capability: "release-attestation", reason: "test-call-failed:boom" }]);
    const falsy = await learn({ realizeToolNeed: (p) => ({ toolName: p.proposedName, testCall: async () => false }) });
    expect(falsy.flatMap((a) => a.toolNeedApplied ?? [])).toEqual([]);
    expect(falsy.flatMap((a) => a.toolNeedRecorded ?? [])[0]!.reason).toMatch(/^test-call-failed:/);
  });

  it("a realizer that declines, or throws while registering, is recorded too", async () => {
    const declined = await learn({ realizeToolNeed: () => undefined });
    expect(once(declined.flatMap((a) => a.toolNeedRecorded ?? []))).toEqual([{ capability: "release-attestation", reason: "declined" }]);
    const threw = await learn({ realizeToolNeed: () => { throw new Error("no sandbox"); } });
    expect(once(threw.flatMap((a) => a.toolNeedRecorded ?? []))).toEqual([{ capability: "release-attestation", reason: "test-call-failed:no sandbox" }]);
  });

  it("applyToolNeed:false reports neither", async () => {
    const off = await learn({ applyToolNeed: false, realizeToolNeed: (p) => ({ toolName: p.proposedName, testCall: () => true }) });
    expect(off.flatMap((a) => [a.toolNeedApplied, a.toolNeedRecorded]).filter((x) => x !== undefined)).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { runElasticSociety } from "./elastic-society.js";
import type { SocietyCandidate } from "./society-emergence.js";
import { createMockDecompositionProvider, runSociety } from "./society-runtime.js";

/**
 * W-062: pins the two society behaviours whose JSDoc used to promise something else, so the
 * rewritten comments (and any docs that quote them) have an executed source.
 */
describe("society options behave as their JSDoc now says (W-062)", () => {
  it("elastic minMembers runs that many members when the decomposer returns fewer units", async () => {
    const forked: number[] = [];
    const result = await runElasticSociety({
      decomposeParallel: async () => [{ id: "only", subtask: "the one unit" }],
      solveMember: async (unit, ctx) => {
        forked.push(ctx.total);
        return `solved ${unit.id}`;
      },
      collaborate: async () => undefined,
      verify: async () => ({ passed: true }),
      minMembers: 3,
      maxMembers: 8
    });
    expect(result.accepted).toBe(true);
    expect(result.peakMembers).toBe(3);
    expect(forked).toEqual([3, 3, 3]);
  });

  const candidates: readonly SocietyCandidate[] = [
    { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
    { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" }
  ];

  it("with neither workerProvider nor workerExecutor, runSociety refuses instead of reporting placeholder work as completed", async () => {
    await expect(runSociety("research and implement a small change", candidates, { societyId: "no-worker" }))
      .rejects.toThrow(/needs a workerProvider or a workerExecutor/);
    await expect(runSociety("research and implement a small change", candidates, { societyId: "no-worker" }, { placeholderWorkers: false }))
      .rejects.toThrow(TypeError);
  });

  it("placeholderWorkers: true runs no model and members return placeholder artifacts", async () => {
    // Given a plan, the placeholders can report completed without any work having been done.
    const planned = await runSociety("research and implement a small change", candidates, { societyId: "no-worker" }, {
      placeholderWorkers: true,
      decompositionProvider: createMockDecompositionProvider([
        { id: "research", objective: "Research the change", role: "explore", dependsOn: [], successCriterion: "notes" },
        { id: "build", objective: "Implement the change", role: "implement", dependsOn: ["research"], successCriterion: "a diff" }
      ])
    });
    expect(planned.status).toBe("completed");
    expect(planned.mergedArtifact).toMatch(/artifact:[^:\s]+:agent-(alpha|beta)/);
    // Without one there is no model to plan with: the runtime's fallback lanes run, and the run says so.
    const unplanned = await runSociety("research and implement a small change", candidates, { societyId: "no-worker" }, { placeholderWorkers: true });
    expect(unplanned.planSubstituted).toBe(true);
    expect(unplanned.status).toBe("partial");
  });
});

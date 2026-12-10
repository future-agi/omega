import { describe, expect, it } from "vitest";
import { optimizeSociety, type AgentTaskFitness, type SocietyAllocation } from "./index.js";

const alloc = (...pairs: [string, string][]): SocietyAllocation => ({ assignments: pairs.map(([taskType, agentId]) => ({ taskType, agentId })) });

describe("omega-society-optimization/v0 — nature/society-grounded collective optimization", () => {
  it("DIVISION OF LABOR: assigns each task to the agent of comparative advantage", () => {
    const fitness: AgentTaskFitness[] = [
      { agentId: "a", taskType: "refactor", successRate: 0.9, sampleSize: 10 },
      { agentId: "b", taskType: "refactor", successRate: 0.5, sampleSize: 10 },
      { agentId: "a", taskType: "search", successRate: 0.4, sampleSize: 10 },
      { agentId: "b", taskType: "search", successRate: 0.85, sampleSize: 10 }
    ];
    // current has it backwards: b on refactor, a on search
    const p = optimizeSociety(fitness, alloc(["refactor", "b"], ["search", "a"]));
    const byTask = Object.fromEntries(p.reassignments.map((r) => [r.taskType, r.toAgentId]));
    expect(byTask.refactor).toBe("a"); // a is better at refactor
    expect(byTask.search).toBe("b"); // b is better at search
    expect(p.reassignments.every((r) => r.reason === "comparative_advantage")).toBe(true);
  });

  it("does NOT reassign when the incumbent already has comparative advantage", () => {
    const fitness: AgentTaskFitness[] = [
      { agentId: "a", taskType: "refactor", successRate: 0.9, sampleSize: 10 },
      { agentId: "b", taskType: "refactor", successRate: 0.5, sampleSize: 10 }
    ];
    const p = optimizeSociety(fitness, alloc(["refactor", "a"]));
    expect(p.reassignments).toEqual([]);
  });

  it("FAIL-SAFE: does not reassign on thin evidence (below minSampleSize)", () => {
    const fitness: AgentTaskFitness[] = [
      { agentId: "a", taskType: "refactor", successRate: 0.9, sampleSize: 1 },
      { agentId: "b", taskType: "refactor", successRate: 0.5, sampleSize: 1 }
    ];
    const p = optimizeSociety(fitness, alloc(["refactor", "b"]), { minSampleSize: 3 });
    expect(p.reassignments).toEqual([]);
  });

  it("discounts cost + rewards coordination quality in comparative advantage", () => {
    const fitness: AgentTaskFitness[] = [
      // a: high success but very expensive; b: slightly lower success, cheap + coordinates well
      { agentId: "a", taskType: "build", successRate: 0.8, cost: 1.0, commQuality: 0.2, sampleSize: 10 },
      { agentId: "b", taskType: "build", successRate: 0.75, cost: 0.1, commQuality: 0.9, sampleSize: 10 }
    ];
    const p = optimizeSociety(fitness, alloc(["build", "a"]), { costWeight: 0.3, commWeight: 0.2 });
    // b's net score (0.75 - 0.03 + 0.18 = 0.90) beats a's (0.8 - 0.3 + 0.04 = 0.54)
    expect(p.reassignments[0]?.toAgentId).toBe("b");
  });

  it("SELECTION: flags chronic underperformers on their assigned task (retrain/retire)", () => {
    const fitness: AgentTaskFitness[] = [
      { agentId: "a", taskType: "refactor", successRate: 0.3, sampleSize: 10 }, // weak → retrain
      { agentId: "b", taskType: "search", successRate: 0.1, sampleSize: 10 } // very weak → retire
    ];
    const p = optimizeSociety(fitness, alloc(["refactor", "a"], ["search", "b"]), { underperformThreshold: 0.4 });
    const byAgent = Object.fromEntries(p.underperformers.map((u) => [u.agentId, u.disposition]));
    expect(byAgent.a).toBe("retrain"); // 0.3 ≥ 0.2 → retrain (becomes a weak-task cohort → skill adapter)
    expect(byAgent.b).toBe("retire"); // 0.1 < 0.2 → retire
  });

  it("is a reversible PROPOSAL only (never applied) + deterministic", () => {
    const fitness: AgentTaskFitness[] = [
      { agentId: "a", taskType: "refactor", successRate: 0.9, sampleSize: 10 },
      { agentId: "b", taskType: "refactor", successRate: 0.5, sampleSize: 10 }
    ];
    const current = alloc(["refactor", "b"]);
    const p1 = optimizeSociety(fitness, current);
    const p2 = optimizeSociety(fitness, current);
    expect(p1.applied).toBe(false);
    expect(p1.rollbackRef).toMatch(/^restore-allocation:\/\//);
    expect(p1.fingerprint).toBe(p2.fingerprint); // deterministic
  });
});

// F-TREE-03 in chat: when a parallel team of the fixed society fails, the society does not report itself done. The
// engine's partial reason, which names the failed team, is what `stoppedEarly` carries to the chat reply
// (society-turn.ts prints it as "Partial result: the team stopped early (...)").
import { describe, expect, it } from "vitest";
import { EchoModelProvider, createMockDecompositionProvider } from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { runSociety } from "./run-society.js";
import type { SocietyEvent } from "./contract.js";

describe("runSociety with a failed parallel team (F-TREE-03)", () => {
  it("stops early with the partial reason that names the failed team instead of reporting success", async () => {
    let failingTeam: string | undefined;
    const events: SocietyEvent[] = [];
    const result = await runSociety({ text: "integrate memory and tools into chat" }, {
      provider: new EchoModelProvider(),
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        { id: "s1", objective: "produce an integration note", role: "researcher", dependsOn: [], successCriterion: "done" },
        { id: "s2", objective: "review the integration note", role: "researcher", dependsOn: ["s1"], successCriterion: "reviewed" },
      ]),
      depth: 2,
      parallelTeams: ["memory and recall integration", "tool and safety integration"],
      beforeNode: async (input) => { if (input.goal.startsWith("Parallel team 2")) failingTeam = input.nodeId; },
      workerExecutor: async (input) => {
        if (input.societyId === failingTeam) throw new Error("the tool registry is unreachable");
        return `${input.assignee} wrote ${input.subtaskId}`;
      },
    }, (event) => events.push(event));

    expect(failingTeam).toBeDefined();
    expect(result.stoppedEarly).toMatch(new RegExp(`^partial: 1 of 2 delegated child teams failed: ${failingTeam} \\("Parallel team 2: tool and safety integration`));
    const rollup = events.find((event): event is Extract<SocietyEvent, { kind: "rollup" }> => event.kind === "rollup");
    expect(rollup?.summary).toBe(result.stoppedEarly);
  });
});

describe("runSociety with a failed parallel team when the root runs its fallback lanes (F-TREE-03)", () => {
  it("stops early with the partial reason that names the failed team, and the roll-up does not report the answer finished", async () => {
    const task = "integrate memory and tools into chat";
    let failingTeam: string | undefined;
    let rootPlanRequests = 0;
    const events: SocietyEvent[] = [];
    const result = await runSociety({ text: task }, {
      provider: new EchoModelProvider(),
      emergenceProvider: createMockEmergenceProvider(),
      // Each team's planner answers with a one-step plan. The root's planner, and any other society's, answers with
      // no plan, so the root runs the runtime's fallback lanes.
      decompositionProvider: {
        id: "teams-only-planner", supports: ["text"],
        async generate(request) {
          const prompt = request.messages.filter((message) => message.role === "user")
            .map((message) => typeof message.content === "string" ? message.content : "").join("\n");
          if (prompt.startsWith("Task instruction:\nSociety goal: Parallel team ")) {
            return { content: JSON.stringify({ mode: "society", subtasks: [
              { id: "s1", objective: "produce an integration note", role: "implement", dependsOn: [], successCriterion: "done" },
            ] }) };
          }
          if (prompt.startsWith(`Task instruction:\nSociety goal: ${task}\n`)) rootPlanRequests += 1;
          return { content: "There is no plan for this goal." };
        },
      },
      depth: 2,
      parallelTeams: ["memory and recall integration", "tool and safety integration"],
      beforeNode: async (input) => { if (input.goal.startsWith("Parallel team 2")) failingTeam = input.nodeId; },
      workerExecutor: async (input) => {
        if (input.societyId === failingTeam) throw new Error("the tool registry is unreachable");
        return `${input.assignee} wrote ${input.subtaskId}`;
      },
    }, (event) => events.push(event));

    expect(failingTeam).toBeDefined();
    expect(rootPlanRequests).toBeGreaterThan(0);
    expect(result.planSubstituted).toBe(true);
    const named = `partial: 1 of 2 delegated child teams failed: ${failingTeam} ("Parallel team 2: tool and safety integration`;
    expect(result.stoppedEarly?.slice(0, named.length)).toBe(named);
    const rollup = events.find((event): event is Extract<SocietyEvent, { kind: "rollup" }> => event.kind === "rollup");
    expect(rollup?.summary).toBe(result.stoppedEarly);
    expect(rollup?.summary).not.toBe("assembled from the fallback lanes");
    expect(result.execution?.["outcome"]).toBe("failed");
  });
});

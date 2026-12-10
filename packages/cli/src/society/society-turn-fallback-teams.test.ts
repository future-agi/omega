// A fixed-society turn whose planners return no usable plan runs the runtime's own fallback lanes in every society,
// its seeded parallel teams included. When every lane of every team finished, the turn returns the members' work with
// the note that the fallback lanes ran instead of a plan: the teams are not reported failed, the turn is not an early
// stop, and a task-tree society node takes the answer as delivered. A team whose member failed is still named, and
// it still stops the turn early.
import { describe, expect, it } from "vitest";
import { EchoModelProvider, type ModelProvider } from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { runSocietyChatTurn, SOCIETY_PLAN_SUBSTITUTED_NOTE } from "./society-turn.js";
import { runSociety } from "./run-society.js";
import type { SocietyEvent } from "./contract.js";

const TASK = "integrate memory and tools into chat";
const TEAMS = ["memory and recall integration", "tool and safety integration"];

/** A planner that answers every society, the root and each team, with no plan, so each runs its fallback lanes. */
function noPlanPlanner(): ModelProvider {
  return {
    id: "no-plan-planner", supports: ["text"],
    async generate() { return { content: "There is no plan for this goal." }; },
  };
}

describe("a fixed-society turn whose seeded parallel teams ran their fallback lanes to the end", () => {
  it("returns the members' work with the fallback note, delivered, and does not call the teams failed", async () => {
    // The echo model echoes each planner prompt, which is no plan: the root and both teams run their fallback lanes.
    const result = await runSocietyChatTurn({ text: TASK, provider: new EchoModelProvider(), depth: 2, parallelTeams: TEAMS });

    expect(result.planSubstituted).toBe(true);
    // Finished is not planned: the answer still says the fallback lanes ran instead of a plan.
    expect(result.text.endsWith(SOCIETY_PLAN_SUBSTITUTED_NOTE)).toBe(true);
    expect(result.text).not.toContain("_Partial result: the team stopped early");
    expect(result.text).not.toContain("delegated child teams failed");
    // A task-tree society node takes a turn's answer as delivered unless the turn marks it not deliverable.
    expect(result.deliverable).not.toBe(false);
    expect(result.text.trim().length).toBeGreaterThan(0);
    expect(result.execution?.outcome).toBe("returned");
  });
});

describe("runSociety when the root and its seeded teams all ran their fallback lanes", () => {
  it("rolls up as assembled from the fallback lanes when every team finished, with no early stop", async () => {
    const events: SocietyEvent[] = [];
    const teamsRun: string[] = [];
    const result = await runSociety({ text: TASK }, {
      provider: new EchoModelProvider(),
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: noPlanPlanner(),
      depth: 2,
      parallelTeams: TEAMS,
      beforeNode: async (input) => { if (input.goal.startsWith("Parallel team ")) teamsRun.push(input.nodeId); },
      workerExecutor: async (input) => `${input.assignee} wrote ${input.subtaskId}`,
    }, (event) => events.push(event));

    expect(teamsRun.length).toBe(2);
    expect(result.planSubstituted).toBe(true);
    expect(result.stoppedEarly).toBeUndefined();
    const rollup = events.find((event): event is Extract<SocietyEvent, { kind: "rollup" }> => event.kind === "rollup");
    expect(rollup?.summary).toBe("assembled from the fallback lanes");
  });

  it("stops early and names only the team whose member failed, not the team that finished on its fallback lanes", async () => {
    let failingTeam: string | undefined;
    const events: SocietyEvent[] = [];
    const result = await runSociety({ text: TASK }, {
      provider: new EchoModelProvider(),
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: noPlanPlanner(),
      depth: 2,
      parallelTeams: TEAMS,
      beforeNode: async (input) => { if (input.goal.startsWith("Parallel team 2")) failingTeam = input.nodeId; },
      workerExecutor: async (input) => {
        if (input.societyId === failingTeam) throw new Error("the tool registry is unreachable");
        return `${input.assignee} wrote ${input.subtaskId}`;
      },
    }, (event) => events.push(event));

    expect(failingTeam).toBeDefined();
    expect(result.planSubstituted).toBe(true);
    const named = `partial: 1 of 2 delegated child teams failed: ${failingTeam} ("Parallel team 2: tool and safety integration`;
    expect(result.stoppedEarly?.slice(0, named.length)).toBe(named);
    expect(result.stoppedEarly).not.toContain("Parallel team 1");
    const rollup = events.find((event): event is Extract<SocietyEvent, { kind: "rollup" }> => event.kind === "rollup");
    expect(rollup?.summary).toBe(result.stoppedEarly);
    expect(result.execution?.["outcome"]).toBe("failed");
  });
});

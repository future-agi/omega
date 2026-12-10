// A fixed-society turn whose planner returned no usable plan runs the runtime's fallback lanes. When they all
// finish and nothing stopped the root, the answer is a partial deliverable with a note, with or without a
// `verifyNode`: only a check of the root that failed (the verifier's verdict) keeps it an early stop. With a
// verifier it used to stop early on every substituted plan, so a task-tree society node failed (SOC-A verify
// HIGH-1: 18 live-controller tests).
//
// Such a turn teaches the brain nothing: its lanes were the runtime's own, not a plan for
// the request. At c1cc26894 the finished substituted answer was written to the shared brain as a soft prior;
// now no brain is offered it, and the turn's `brainContribution` records the skip with its reason.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EchoModelProvider, type ModelProvider } from "@omega/core";
import { runSocietyChatTurn, SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP, SOCIETY_PLAN_SUBSTITUTED_NOTE } from "./society-turn.js";
import { EMPTY_BRAIN_RECALL } from "./brain.js";
import { createFileBrain } from "./brain-store.js";

/** The echo model: an echoed planner prompt is no plan, so every society of the turn substitutes. */
function noPlanProvider(): ModelProvider {
  return new EchoModelProvider();
}

/** The echo model, except that it answers the society planner with a two-lane plan: a planned turn. */
function planningProvider(): ModelProvider {
  const echo = new EchoModelProvider();
  return {
    id: echo.id,
    supports: ["text"],
    async generate(request) {
      if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") {
        return { content: JSON.stringify({ mode: "society", subtasks: [
          { id: "work", objective: "Do the requested work", role: "implement", dependsOn: [], successCriterion: "work done" },
          { id: "check", objective: "Check the work against the request", role: "review", dependsOn: ["work"], successCriterion: "work checked" },
        ], chainReason: "The check reads the finished work, so it cannot start before the work exists." }) };
      }
      return echo.generate(request);
    },
  };
}

function captureBrain() {
  const contributions: Array<{ executionVerified: boolean }> = [];
  return {
    contributions,
    brain: {
      async recall() { return EMPTY_BRAIN_RECALL; },
      async contribute(c: { executionVerified: boolean }) { contributions.push({ executionVerified: c.executionVerified }); return { written: true } as never; }
    } as unknown as NonNullable<Parameters<typeof runSocietyChatTurn>[0]["brain"]>
  };
}

describe("a fixed-society turn whose plan was substituted, with a verifyNode", () => {
  for (const depth of [0, 1]) {
    it(`returns the fallback lanes' answer with the note when the verifier failed no check of the root (depth ${depth})`, async () => {
      const { brain, contributions } = captureBrain();
      const checked: string[] = [];
      const result = await runSocietyChatTurn({
        text: "summarize the release notes", provider: noPlanProvider(), depth, brain,
        verifyNode: async (input) => { checked.push(input.nodeId); return { ok: true, verified: false, reason: "nothing runnable to check" }; },
      });
      expect(checked.length).toBeGreaterThan(0);
      expect(result.planSubstituted).toBe(true);
      expect(result.deliverable).not.toBe(false);
      expect(result.execution?.outcome).toBe("returned");
      expect(result.text).not.toContain("_Partial result: the team stopped early");
      expect(result.text.endsWith(SOCIETY_PLAN_SUBSTITUTED_NOTE)).toBe(true);
      // No brain is offered a substituted turn: no insight, no roster, no soft prior. The skip is recorded.
      expect(contributions).toEqual([]);
      expect(result.brainContribution).toEqual({ written: false, reason: SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP });
    });
  }

  it("writes nothing to a real shared brain, and records why", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-substituted-brain-"));
    try {
      const brain = createFileBrain(dir, true);
      const result = await runSocietyChatTurn({
        text: "summarize the release notes for the caching layer", provider: noPlanProvider(), depth: 0, brain,
        sessionId: "substituted-session",
      });
      expect(result.planSubstituted).toBe(true);
      expect(result.deliverable).not.toBe(false);
      // At c1cc26894 this turn wrote its answer to the brain as a soft prior (insights-brain.json).
      expect(await readdir(dir)).not.toContain("insights-brain.json");
      const recall = await createFileBrain(dir, true).recall({ text: "release notes caching layer" });
      expect(recall.insights).toEqual([]);
      expect(recall.verifiedSolutions).toEqual([]);
      expect(result.brainContribution).toEqual({ written: false, reason: SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const plannedTurnOnFreshBrain = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-planned-brain-"));
    try {
      const result = await runSocietyChatTurn({
        text: "summarize the release notes for the caching layer", provider: planningProvider(), depth: 0,
        brain: createFileBrain(dir, true), sessionId: "planned-session",
      });
      const recall = await createFileBrain(dir, true).recall({ text: "release notes caching layer" });
      return { result, recall };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it("control: a planned turn on the same kind of brain still learns", async () => {
    const { result, recall } = await plannedTurnOnFreshBrain();
    expect(result.planSubstituted).toBeUndefined();
    expect(recall.insights.length).toBeGreaterThan(0);
  });

  it("records the brain's own write result on a planned turn (brainContribution)", async () => {
    const { result } = await plannedTurnOnFreshBrain();
    expect(result.brainContribution).toEqual({ written: true });
  });

  it("stops early, and writes no prior, when the verifier failed the root's check", async () => {
    const { brain, contributions } = captureBrain();
    const result = await runSocietyChatTurn({
      text: "write and run the release check", provider: noPlanProvider(), depth: 0, brain,
      verifyNode: async () => ({ ok: false, reason: "execution FAILED (bash, exit 1)" }),
    });
    expect(result.planSubstituted).toBe(true);
    expect(result.deliverable).toBe(false);
    expect(result.execution?.outcome).toBe("failed");
    expect(result.text).toContain("_Partial result: the team stopped early");
    expect(contributions).toEqual([]);
  });

  it("stops early when the verifier's check of the root threw", async () => {
    const result = await runSocietyChatTurn({
      text: "write and run the release check", provider: noPlanProvider(), depth: 0,
      verifyNode: async () => { throw new Error("sandbox unavailable"); },
    });
    expect(result.planSubstituted).toBe(true);
    expect(result.deliverable).toBe(false);
  });
});

// An elastic chat turn whose decomposer returned no units (prose, an empty array or a throw) runs the core
// engine's own whole-task unit, "Complete the entire task end-to-end.". Such a round's answer is not a plan's, so
// lead ruling 213 (b) applies as on the fixed society: no brain is offered it (SOC-A-b verify HIGH-2). At
// 98b438adc it was saved, as a verified solution with that placeholder as its decomposition when the execution
// check passed, and as a soft prior without one. `brainContribution` records what became of the answer at the brain,
// on every turn that reaches that step. Lead ruling 262: such a turn also sets `planSubstituted` and ends its answer
// with SOCIETY_ELASTIC_WHOLE_TASK_NOTE, so the user knows the request was not split (at 27a917be5 it did neither).
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { runElasticSocietyChatTurn, SOCIETY_ELASTIC_WHOLE_TASK_NOTE, type ElasticMemberRunner } from "./elastic-turn.js";
import { SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP } from "./society-turn.js";
import { EMPTY_BRAIN_RECALL, type BrainContribution, type SocietyBrain } from "./brain.js";
import { createFileBrain } from "./brain-store.js";

const ANSWER = "Cache the API responses at the CDN edge with a 60 second TTL and purge them on every deploy.";
const WHOLE_TASK_UNIT = "Complete the entire task end-to-end.";

type DecomposerReply = string | Error;

/**
 * Scripted model: the decomposer gives one reply per round (the last repeats); a member answers its unit unless
 * the unit is listed in `emptyFor` (an empty reply is a failed member); the joiner merges.
 */
function scriptedProvider(decomposer: readonly DecomposerReply[], emptyFor: readonly string[] = []) {
  const units: string[] = [];
  let round = 0;
  const provider: ModelProvider = {
    id: "elastic-brain-fixture",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const id = request.agent.id;
      const serialized = JSON.stringify(request.messages);
      if (id === "elastic-decomposer") {
        const reply = decomposer[Math.min(round, decomposer.length - 1)]!;
        round += 1;
        if (reply instanceof Error) throw reply;
        return { content: reply };
      }
      if (id === "elastic-joiner") return { content: `merged: ${ANSWER}` };
      const unit = [WHOLE_TASK_UNIT, "half one", "half two", "only lane"].find((u) => serialized.includes(`Your assigned sub-task:\\n${u}`));
      units.push(unit ?? "?");
      return { content: unit !== undefined && emptyFor.includes(unit) ? "" : `${ANSWER} (${unit ?? "unit"})` };
    },
  } as unknown as ModelProvider;
  return { provider, units };
}

function captureBrain(write: () => Promise<{ written: boolean; reason?: string }> = async () => ({ written: true })) {
  const contributions: BrainContribution[] = [];
  const brain: SocietyBrain = {
    dir: "elastic-brain",
    shared: true,
    async recall() { return EMPTY_BRAIN_RECALL; },
    async contribute(c) { contributions.push(c); return await write(); },
  };
  return { brain, contributions };
}

const passes = async () => ({ ok: true, reason: "execution passed (bash, exit 0)" });
const SKIPPED = { written: false, reason: SOCIETY_PLAN_SUBSTITUTED_BRAIN_SKIP };

describe("an elastic turn whose decomposer returned no units teaches the brain nothing", () => {
  for (const [name, reply] of [
    ["prose, no JSON array", "I cannot split this request."],
    ["an empty array", "[]"],
    ["a throw", new Error("decomposer unavailable")],
  ] as const) {
    it(`writes nothing when the decomposer gave ${name}, though the execution check passed, and says why`, async () => {
      const { provider, units } = scriptedProvider([reply]);
      const { brain, contributions } = captureBrain();
      const result = await runElasticSocietyChatTurn({
        text: "how should we cache the API responses", provider, brain, sessionId: "s", verifyNode: passes,
      });
      // The whole-task member ran and its answer is the turn's answer, with the note after it.
      expect(units).toEqual([WHOLE_TASK_UNIT]);
      expect(result.deliverable).toBe(true);
      expect(result.text).toBe(`${ANSWER} (${WHOLE_TASK_UNIT})\n\n${SOCIETY_ELASTIC_WHOLE_TASK_NOTE}`);
      expect(result.planSubstituted).toBe(true);
      // At 98b438adc: one contribution, executionVerified true, decomposition ["Complete the entire task end-to-end."].
      expect(contributions).toEqual([]);
      expect(result.brainContribution).toEqual(SKIPPED);
    });
  }

  it("writes no soft prior either when there is no execution check", async () => {
    const { provider } = scriptedProvider(["no units here"]);
    const { brain, contributions } = captureBrain();
    const result = await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider, brain });
    expect(contributions).toEqual([]);
    expect(result.brainContribution).toEqual(SKIPPED);
  });

  it("writes nothing with a two-lane minimum too (the minimum keeps no units empty)", async () => {
    const { provider, units } = scriptedProvider(["no units here"]);
    const { brain, contributions } = captureBrain();
    const result = await runElasticSocietyChatTurn({
      text: "how should we cache the API responses", provider, brain, verifyNode: passes, minimumIndependentMembers: 2,
    });
    expect(units).toEqual([WHOLE_TASK_UNIT]);
    expect(contributions).toEqual([]);
    expect(result.brainContribution).toEqual(SKIPPED);
  });

  it("writes nothing to a real shared brain", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-elastic-no-units-brain-"));
    try {
      const { provider } = scriptedProvider(["no units here"]);
      const result = await runElasticSocietyChatTurn({
        text: "how should we cache the API responses for the storefront", provider,
        brain: createFileBrain(dir, true), sessionId: "elastic-no-units", verifyNode: passes,
      });
      expect(result.brainContribution).toEqual(SKIPPED);
      const recall = await createFileBrain(dir, true).recall({ text: "cache the API responses storefront" });
      expect(recall.verifiedSolutions).toEqual([]);
      expect(recall.insights).toEqual([]);
      expect(recall.decompositions).toEqual([]);
      // Nothing was written: no insight, verified-solution or decomposition file.
      expect((await readdir(dir)).filter((name) => ["insights-brain.json", "verified-tree.json", "decompositions-tree.json"].includes(name))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("judges the accepted round: a planned round that failed, then a whole-task round that passed, writes nothing", async () => {
    // Round 1 plans two halves whose members both return nothing, so the round fails; round 2's decomposer gives
    // no units, and the whole-task member's answer is accepted.
    const { provider, units } = scriptedProvider([JSON.stringify(["half one", "half two"]), "no units now"], ["half one", "half two"]);
    const { brain, contributions } = captureBrain();
    const result = await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider, brain, verifyNode: passes });
    expect([...new Set(units)]).toEqual(["half one", "half two", WHOLE_TASK_UNIT]); // an empty member reply is retried
    expect(result.deliverable).toBe(true);
    expect(contributions).toEqual([]);
    expect(result.brainContribution).toEqual(SKIPPED);
  });
});

describe("controls: an elastic turn that ran its decomposer's units still learns", () => {
  it("two real units: one verified contribution with the decomposer's units", async () => {
    const { provider } = scriptedProvider([JSON.stringify(["half one", "half two"])]);
    const { brain, contributions } = captureBrain();
    await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider, brain, verifyNode: passes });
    expect(contributions).toHaveLength(1);
    expect(contributions[0]).toMatchObject({ executionVerified: true, decomposition: ["half one", "half two"] });
  });

  it("a whole-task round that failed, then a planned round that passed: learns the planned round", async () => {
    const { provider, units } = scriptedProvider(["no units yet", JSON.stringify(["only lane"])], [WHOLE_TASK_UNIT]);
    const { brain, contributions } = captureBrain();
    await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider, brain, verifyNode: passes });
    expect([...new Set(units)]).toEqual([WHOLE_TASK_UNIT, "only lane"]);
    expect(contributions).toHaveLength(1);
    expect(contributions[0]).toMatchObject({ executionVerified: true, decomposition: ["only lane"] });
  });
});

describe("brainContribution on every elastic turn that reaches the brain step", () => {
  it("is the brain's own write result on a planned turn", async () => {
    const { provider } = scriptedProvider([JSON.stringify(["half one", "half two"])]);
    const { brain } = captureBrain(async () => ({ written: false, reason: "duplicate of an earlier solution" }));
    const result = await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider, brain, verifyNode: passes });
    expect(result.brainContribution).toEqual({ written: false, reason: "duplicate of an earlier solution" });
  });

  it("names a failed execution check, and nothing is written", async () => {
    const { provider } = scriptedProvider([JSON.stringify(["half one", "half two"])]);
    const { brain, contributions } = captureBrain();
    const result = await runElasticSocietyChatTurn({
      text: "how should we cache the API responses", provider, brain,
      verifyNode: async () => ({ ok: false, reason: "execution FAILED (bash, exit 1)" }),
    });
    expect(contributions).toEqual([]);
    expect(result.brainContribution).toEqual({ written: false, reason: "the execution check failed the answer, so it is not saved" });
  });

  it("names a brain write that threw", async () => {
    const { provider } = scriptedProvider([JSON.stringify(["half one", "half two"])]);
    const { brain } = captureBrain(async () => { throw new Error("disk full"); });
    const result = await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider, brain });
    expect(result.brainContribution).toEqual({ written: false, reason: "the brain write failed, so nothing was saved" });
  });

  it("is absent without a brain, and on an interrupted turn", async () => {
    const { provider } = scriptedProvider([JSON.stringify(["half one", "half two"])]);
    expect((await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider })).brainContribution).toBeUndefined();
    const { brain, contributions } = captureBrain();
    const aborted = await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider, brain, signal: AbortSignal.abort() });
    expect(aborted.brainContribution).toBeUndefined();
    expect(contributions).toEqual([]);
  });
});

/**
 * A lane that holds the event loop past a short deadline, then answers (only the `slow` unit, when one is named): the
 * turn stops after the fork with the round's lanes kept, since no timer and no other lane's check runs meanwhile.
 */
function laneAfterDeadline(ms: number, slow?: string): ElasticMemberRunner {
  return async ({ unit }) => {
    const until = Date.now() + ms;
    while ((slow === undefined || unit.subtask === slow) && Date.now() < until) { /* the deadline passes */ }
    return `${ANSWER} (${unit.subtask})`;
  };
}

describe("an elastic answer from the whole-task unit says so: planSubstituted and the note", () => {
  for (const [name, reply] of [
    ["prose, no JSON array", "I cannot split this request."],
    ["a throw", new Error("decomposer unavailable")],
  ] as const) {
    for (const check of ["an execution check", "no execution check"] as const) {
      it(`sets planSubstituted and ends the answer with the note when the decomposer gave ${name}, with ${check}`, async () => {
        const { provider } = scriptedProvider([reply]);
        const result = await runElasticSocietyChatTurn({
          text: "how should we cache the API responses", provider, ...(check === "an execution check" ? { verifyNode: passes } : {}),
        });
        expect(result.planSubstituted).toBe(true);
        expect(result.deliverable).toBe(true);
        expect(result.text).toBe(`${ANSWER} (${WHOLE_TASK_UNIT})\n\n${SOCIETY_ELASTIC_WHOLE_TASK_NOTE}`);
        // The settled tree, which the TUI shows, carries the same answer.
        expect(result.tree.final).toBe(result.text);
      });
    }
  }

  it("a planned round that failed, then a whole-task round that passed: the accepted round decides, flag and note", async () => {
    const { provider } = scriptedProvider([JSON.stringify(["half one", "half two"]), "no units now"], ["half one", "half two"]);
    const result = await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider });
    expect(result.planSubstituted).toBe(true);
    expect(result.text.endsWith(`\n\n${SOCIETY_ELASTIC_WHOLE_TASK_NOTE}`)).toBe(true);
  });

  it("a stopped turn whose partial answer keeps the whole-task lane: flag, and the note after the partial line", async () => {
    const { provider } = scriptedProvider(["no units here"]);
    const result = await runElasticSocietyChatTurn({
      text: "how should we cache the API responses", provider, memberRunner: laneAfterDeadline(250), deadlineMs: 150,
    });
    expect(result.deliverable).toBe(false);
    expect(result.planSubstituted).toBe(true);
    expect(result.text).toContain(`${ANSWER} (${WHOLE_TASK_UNIT})`);
    expect(result.text).toMatch(/_Partial result: [^\n]*_\n\n/);
    expect(result.text.endsWith(`\n\n${SOCIETY_ELASTIC_WHOLE_TASK_NOTE}`)).toBe(true);
    expect(result.tree.final).toBe(result.text);
  });

  it("a stopped turn that kept no lane of the whole-task round: no flag and no note (its answer came from no round)", async () => {
    const { provider } = scriptedProvider(["no units here"]);
    const result = await runElasticSocietyChatTurn({
      text: "how should we cache the API responses", provider, deadlineMs: 150,
      memberRunner: async () => { await new Promise((resolve) => setTimeout(resolve, 400)); return "too late"; },
    });
    expect(result.deliverable).toBe(false);
    expect(result.text).toContain("stopped before producing an answer");
    expect(result.planSubstituted).toBeUndefined();
    expect(result.text.endsWith("ask me again, or narrow the task.")).toBe(true); // no note after the close
  });
});

describe("controls: an elastic answer from the decomposer's own units sets no flag and adds no note", () => {
  it("two real units", async () => {
    const { provider } = scriptedProvider([JSON.stringify(["half one", "half two"])]);
    const result = await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider, verifyNode: passes });
    expect(result.planSubstituted).toBeUndefined();
    expect(result.text).toBe(`merged: ${ANSWER}`);
  });

  it("a whole-task round that failed, then a planned round that passed", async () => {
    const { provider } = scriptedProvider(["no units yet", JSON.stringify(["only lane"])], [WHOLE_TASK_UNIT]);
    const result = await runElasticSocietyChatTurn({ text: "how should we cache the API responses", provider });
    expect(result.planSubstituted).toBeUndefined();
    expect(result.text).toBe(`${ANSWER} (only lane)`);
  });

  it("a stopped turn whose partial answer keeps only planned lanes", async () => {
    const { provider } = scriptedProvider([JSON.stringify(["half one", "half two"])]);
    const result = await runElasticSocietyChatTurn({
      text: "how should we cache the API responses", provider, memberRunner: laneAfterDeadline(250, "half two"), deadlineMs: 150,
    });
    expect(result.deliverable).toBe(false);
    expect(result.text).toContain(`${ANSWER} (half one)`);
    expect(result.text).toContain(`${ANSWER} (half two)`);
    expect(result.planSubstituted).toBeUndefined();
    expect(result.text).toMatch(/_Partial result: [^\n]*_$/); // the partial line ends the answer: no note after it
  });
});

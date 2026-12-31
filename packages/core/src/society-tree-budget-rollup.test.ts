/**
 * F-TREE-02 conformance (society tree): a charter's token budget covers the node and everything below it. Every model
 * call is charged to its node and all its ancestors; seeds and grown helpers draw from the parent's remainder; the
 * usage is reported per node and per tree. Through the public SDK entry (`./index.js`).
 *
 * The scenario is the probe's (society-works tree/probes/p2-society-tree.mjs --only tokens-rollup): a root with a
 * 60-token charter, two seeded supplier teams with no token budget of their own, and a scripted model that reports
 * 25 tokens a call. Before the fix the tree spent 225 tokens in 9 calls.
 */
import { describe, expect, it } from "vitest";
import { runSocietyTree, type Charter, type SocietyRuntimeOptions } from "./index.js";
import { functionModel } from "./testing.js";
import type { ModelRequest } from "./types.js";

const CANDIDATES = [
  { id: "analyst", name: "Analyst", capabilities: "gathers information explores problem space" },
  { id: "builder", name: "Builder", capabilities: "implements solution" },
  { id: "reviewer", name: "Reviewer", capabilities: "reviews critiques correctness" },
];
const ROOT_GOAL = "Pick one supplier for 500 widgets that can deliver within 14 days.";
const charter = (goal: string, depthRemaining: number, tokens?: number): Charter => ({
  goal, successCriteria: [goal], authorityScope: ["execute", "decompose", "delegate"],
  budget: { steps: 4, depthRemaining, ...(tokens !== undefined ? { tokens } : {}) },
});
const userText = (request: ModelRequest): string => request.messages.filter((m) => m.role === "user")
  .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
const usage = { inputTokens: 15, outputTokens: 10, totalTokens: 25 };

/** Plans two subtasks per goal; every call reports 25 tokens. `pickWrongFirst` makes the root's first pick fail its check. */
function scripted(options: { readonly pickWrongFirst?: boolean } = {}) {
  return functionModel({
    id: "scripted-society-model",
    respond: (request) => {
      const user = userText(request);
      const goal = /^Society goal: (.*)$/m.exec(user)?.[1];
      if (goal !== undefined) {
        return { usage, content: JSON.stringify({ mode: "society", rationale: "gather, then decide", subtasks: [
          { id: "subtask-1", objective: `Gather facts. Goal: ${goal}`, role: "explore", dependsOn: [], successCriterion: "facts" },
          { id: "subtask-2", objective: `Decide. Goal: ${goal}`, role: "review", dependsOn: ["subtask-1"], successCriterion: "a decision" },
        ] }) };
      }
      const first = user.split("\n")[0] ?? "";
      if (first.startsWith("Decide") && options.pickWrongFirst === true) {
        return { usage, content: /verification failed/.test(user) ? "PICK Acme lead=9d" : "PICK Bolt lead=21d" };
      }
      return { usage, content: first.startsWith("Decide") ? "PICK Acme lead=9d" : "FACTS gathered" };
    },
  });
}

function ids(): () => string { let n = 0; return () => `node-${++n}`; }
// roleSource "fixed": no node spends a call proposing roles from its goal (SOC-T2-EMERGE), so the counts below are the
// plan and member calls of the probe's scenario. The last test counts the role proposals too.
const runtime = (model: ReturnType<typeof scripted>): SocietyRuntimeOptions =>
  ({ decompositionProvider: model, workerProvider: model, maxPeerRounds: 0, roleSource: "fixed" });

describe("runSocietyTree hierarchical token budget (F-TREE-02)", () => {
  it("tokens-rollup: the root's 60-token charter bounds its seeded teams, which have no budget of their own", async () => {
    const model = scripted();
    const tree = await runSocietyTree(charter(ROOT_GOAL, 2, 60), CANDIDATES, { societyId: "root" }, {
      initialSubSocietyCharters: ["Acme", "Bolt"].map((n) => charter(`Quote supplier ${n}`, 1)),
      idGen: ids(), runtimeOptions: runtime(model),
    });
    // The two seeded teams run concurrently under one shared cap. Scheduling may let one team take the final
    // admitted call before the other starts; assert the shared ledger and termination invariants rather than an order.
    expect(model.calls).toBeGreaterThanOrEqual(3);
    expect(model.calls).toBeLessThanOrEqual(4);
    expect(tree.usage).toMatchObject({ subtreeModelCalls: model.calls, subtreeTokens: model.calls * 25, tokenLimit: 60 });
    let teamCalls = 0;
    for (const id of ["node-2", "node-3"]) {
      const team = tree.rootResult.subResults.get(id)!;
      teamCalls += team.usage.modelCalls;
      expect(team.usage.tokens).toBe(team.usage.modelCalls * 25);
      expect(team.usage.subtreeTokens).toBe(team.usage.modelCalls * 25);
      expect(team.usage.tokenLimit).toBeUndefined();
      expect(team.succeeded || team.runResult.terminatedBy === "tokens:60").toBe(true);
    }
    expect(teamCalls).toBe(model.calls);
    expect(tree.rootResult.succeeded).toBe(false);
    expect(tree.rootResult.terminationReason).toBe("terminated: tokens:60");
    expect(tree.rootResult.usage).toMatchObject({ modelCalls: 0, subtreeModelCalls: model.calls, subtreeTokens: model.calls * 25 });
  });

  it("a seed's own token budget is a sub-limit inside the root's", async () => {
    const model = scripted();
    const tree = await runSocietyTree(charter(ROOT_GOAL, 2, 1_000), CANDIDATES, { societyId: "root" }, {
      initialSubSocietyCharters: [charter("Quote supplier Acme", 1, 30), charter("Quote supplier Bolt", 1)],
      idGen: ids(), runtimeOptions: runtime(model),
    });
    const acme = tree.rootResult.subResults.get("node-2")!;
    expect(acme.runResult.terminatedBy).toBe("tokens:30");
    expect(acme.usage).toMatchObject({ subtreeTokens: 50, tokenLimit: 30 });
    expect(tree.rootResult.subResults.get("node-3")!.succeeded).toBe(true);
    expect(tree.usage.subtreeTokens).toBe(50 + 75 + 75);
  });

  it("a grown helper draws from the parent's remainder: its charter gets the smaller of half and what is left", async () => {
    const model = scripted({ pickWrongFirst: true });
    const tree = await runSocietyTree(charter(ROOT_GOAL, 2, 100), CANDIDATES, { societyId: "root" }, {
      idGen: ids(), runtimeOptions: runtime(model),
      verifyNode: async ({ artifact }) => {
        const pick = [...artifact.matchAll(/PICK (\w+) lead=(\d+)d/g)].at(-1);
        return pick !== undefined && Number(pick[2]) <= 14 ? { ok: true } : { ok: false, reason: "the pick misses the deadline" };
      },
    });
    const helper = tree.rootNode.subSocieties.find((child) => child.charter.goal.startsWith("Resolve the unmet goal"))!;
    // The root spent 75 of its 100 tokens (plan, gather, decide) before it grew the helper: half would be 50.
    expect(helper.charter.budget.tokens).toBe(25);
    expect(tree.usage.subtreeTokens).toBeLessThanOrEqual(100);
    expect(tree.rootResult.succeeded).toBe(false);
  });

  it("depth 2: a helper grown under a seeded team is charged to the team and to the root, and the root's cap binds it", async () => {
    // Every call reports 10 tokens. The seeded team's first check fails, so it grows a helper under itself:
    // root -> team (node-2) -> helper. Neither the team nor the helper has a token budget of its own.
    const run = async (rootTokens?: number) => {
      // The planner gets a usable two-lane plan: a substituted plan would leave every node partial, and a partial
      // node with depth left grows a helper of its own (SOC-A), which is not this scenario.
      const plan = JSON.stringify({ mode: "society", rationale: "do, then check", subtasks: [
        { id: "subtask-1", objective: "Do the work", role: "explore", dependsOn: [], successCriterion: "work" },
        { id: "subtask-2", objective: "Check the work", role: "review", dependsOn: ["subtask-1"], successCriterion: "a check" },
      ] });
      const model = functionModel({ id: "flat-model", respond: async (request) => ({
        content: request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner" ? plan : "work done",
        usage: { totalTokens: 10 },
      }) });
      let firstTeamCheck = true;
      const tree = await runSocietyTree(charter("Combine the teams", 3, rootTokens), CANDIDATES, { societyId: "root" }, {
        initialSubSocietyCharters: [charter("Team Alpha work", 2)],
        verifyNode: async (input) => {
          if (input.goal === "Team Alpha work" && firstTeamCheck) { firstTeamCheck = false; return { ok: false, reason: "recheck" }; }
          return { ok: true };
        },
        // roleSource "fixed": no role-proposal call (SOC-T2-EMERGE), so each node makes 3 calls: the plan and two lanes.
        idGen: ids(), runtimeOptions: { decompositionProvider: model, workerProvider: model, maxPeerRounds: 0, roleSource: "fixed" },
      });
      const team = tree.rootResult.subResults.get("node-2")!;
      const helpers = [...team.subResults.values()];
      return { tree, team, helpers, calls: model.calls };
    };

    const open = await run();
    expect(open.tree.metrics.maxDepthReached).toBe(2);
    expect(open.helpers).toHaveLength(1);
    const helper = open.helpers[0]!;
    expect(helper.usage).toEqual({ modelCalls: 3, tokens: 30, subtreeModelCalls: 3, subtreeTokens: 30 });
    expect(open.team.usage).toEqual({ modelCalls: 3, tokens: 30, subtreeModelCalls: 6, subtreeTokens: 60 });
    // The grandchild's calls reach the root: the root's subtree holds every call the model saw.
    expect(open.tree.usage).toEqual({ modelCalls: 3, tokens: 30, subtreeModelCalls: open.calls, subtreeTokens: 10 * open.calls });
    expect(open.calls).toBe(9);

    // A 50-token root: the team spends 30, so the helper under it stops at the root's cap after 2 calls.
    const capped = await run(50);
    expect(capped.calls).toBe(5);
    expect(capped.helpers).toHaveLength(1);
    expect(capped.helpers[0]!.runResult.terminatedBy).toBe("tokens:50");
    expect(capped.helpers[0]!.usage).toMatchObject({ modelCalls: 2, subtreeTokens: 20 });
    expect(capped.team.usage).toMatchObject({ modelCalls: 3, subtreeModelCalls: 5, subtreeTokens: 50 });
    expect(capped.tree.usage).toMatchObject({ modelCalls: 0, subtreeModelCalls: 5, subtreeTokens: 50, tokenLimit: 50 });
    expect(capped.tree.rootResult.terminationReason).toBe("terminated: tokens:50");
  });

  it("without any token budget, the usage of every node and of the tree is reported", async () => {
    const model = scripted();
    const tree = await runSocietyTree(charter(ROOT_GOAL, 2), CANDIDATES, { societyId: "root" }, {
      initialSubSocietyCharters: ["Acme", "Bolt"].map((n) => charter(`Quote supplier ${n}`, 1)),
      idGen: ids(), runtimeOptions: runtime(model),
    });
    expect(tree.rootResult.succeeded).toBe(true);
    expect(model.calls).toBe(9);
    expect(tree.usage).toEqual({ modelCalls: 3, tokens: 75, subtreeModelCalls: 9, subtreeTokens: 225 });
    expect(tree.rootResult.usage).toEqual(tree.usage);
    expect(tree.rootResult.subResults.get("node-2")!.usage).toEqual({ modelCalls: 3, tokens: 75, subtreeModelCalls: 3, subtreeTokens: 75 });
  });

  it("a node's role proposal from its goal is a counted call, charged to the node and its ancestors", async () => {
    // Without roles or roleSource "fixed", each of the 3 nodes first asks the model for roles from its goal
    // (SOC-T2-EMERGE). The reply is not a role list, so the fixed roles serve, but the call is spent and counted.
    const model = scripted();
    const tree = await runSocietyTree(charter(ROOT_GOAL, 2), CANDIDATES, { societyId: "root" }, {
      initialSubSocietyCharters: ["Acme", "Bolt"].map((n) => charter(`Quote supplier ${n}`, 1)),
      idGen: ids(), runtimeOptions: { decompositionProvider: model, workerProvider: model, maxPeerRounds: 0 },
    });
    expect(tree.rootResult.succeeded).toBe(true);
    expect(model.calls).toBe(12);
    expect(tree.usage).toEqual({ modelCalls: 4, tokens: 100, subtreeModelCalls: 12, subtreeTokens: 300 });
    expect(tree.rootResult.subResults.get("node-2")!.usage).toEqual({ modelCalls: 4, tokens: 100, subtreeModelCalls: 4, subtreeTokens: 100 });
  });
});

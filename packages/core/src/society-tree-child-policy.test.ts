/**
 * F-TREE-03 conformance: a society tree parent never reports success while a delegated child team failed, unless a
 * helper or the parent's verifyNode explicitly covers that child. Through the public SDK entry (`./index.js`).
 *
 * The scenario is the probe's (society-works tree/probes/p2-society-tree.mjs --only failed-child): a root that picks
 * a supplier, two seeded supplier teams, and a model scripted to play the planner and the members. Bolt's team cannot
 * get its quote: its member's model call throws.
 */
import { describe, expect, it } from "vitest";
import { runSocietyTree, type Charter, type RunSocietyTreeOptions, type SocietyTreeResult } from "./index.js";
import { functionModel } from "./testing.js";
import type { ModelRequest } from "./types.js";

const CANDIDATES = [
  { id: "analyst", name: "Analyst", capabilities: "gathers information explores problem space" },
  { id: "builder", name: "Builder", capabilities: "implements solution" },
  { id: "reviewer", name: "Reviewer", capabilities: "reviews critiques correctness" },
];
const QUOTES: Record<string, { unit: number; lead: number }> = { Acme: { unit: 12.5, lead: 9 }, Bolt: { unit: 11, lead: 21 } };
const ROOT_GOAL = "Pick one supplier for 500 widgets that can deliver within 14 days. End with a line PICK <name> lead=<days>d.";
const charter = (goal: string, depthRemaining: number): Charter => ({
  goal, successCriteria: [goal], budget: { steps: 4, depthRemaining }, authorityScope: ["execute", "decompose", "delegate"],
});
const userText = (request: ModelRequest): string => request.messages.filter((m) => m.role === "user")
  .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

/** The probe's scripted model: plans per goal, answers per subtask; `failQuoteFor` makes that supplier's member call throw. */
function scripted(options: { readonly failQuoteFor?: readonly string[]; readonly pickWrongFirst?: boolean } = {}) {
  return functionModel({
    id: "scripted-society-model",
    respond: (request) => {
      const user = userText(request);
      const goal = /^Society goal: (.*)$/m.exec(user)?.[1];
      if (goal !== undefined) {
        const supplier = /^Quote supplier (\w+)/.exec(goal)?.[1];
        const subtasks = supplier !== undefined
          ? [{ id: "subtask-1", objective: `Collect the quote of ${supplier}`, role: "explore", dependsOn: [], successCriterion: `a QUOTE line for ${supplier}` },
             { id: "subtask-2", objective: `Check the ${supplier} quote`, role: "review", dependsOn: ["subtask-1"], successCriterion: `a CHECKED line for ${supplier}` }]
          : [{ id: "subtask-1", objective: "Tabulate every supplier quote", role: "explore", dependsOn: [], successCriterion: "one QUOTE line per supplier" },
             { id: "subtask-2", objective: `Recommend one supplier. Goal: ${goal}`, role: "review", dependsOn: ["subtask-1"], successCriterion: "one PICK line" }];
        return { content: JSON.stringify({ mode: "society", rationale: "gather, then decide", subtasks }) };
      }
      const first = user.split("\n")[0] ?? "";
      let m: RegExpExecArray | null;
      if ((m = /Collect the quote of (\w+)/.exec(first))) {
        if (options.failQuoteFor?.includes(m[1]!)) throw new Error(`429 rate limited (${m[1]})`);
        return { content: `QUOTE ${m[1]} unit=$${QUOTES[m[1]!]!.unit.toFixed(2)} lead=${QUOTES[m[1]!]!.lead}d` };
      }
      if ((m = /Check the (\w+) quote/.exec(first))) return { content: `CHECKED ${m[1]} matches` };
      if (first.startsWith("Tabulate")) return { content: Object.keys(QUOTES).map((n) => `QUOTE ${n} unit=$${QUOTES[n]!.unit.toFixed(2)} lead=${QUOTES[n]!.lead}d`).join("\n") };
      if (first.includes("Recommend one supplier")) {
        return options.pickWrongFirst === true && !/verification failed/.test(user) ? { content: "PICK Bolt lead=21d" } : { content: "PICK Acme lead=9d" };
      }
      return { content: "Done." };
    },
  });
}

/** The probe's check: a supplier team must show its QUOTE; the root's last PICK must deliver within 14 days. */
const checkAnswer: NonNullable<RunSocietyTreeOptions["verifyNode"]> = async ({ goal, artifact }) => {
  const supplier = /^Quote supplier (\w+)/.exec(goal)?.[1];
  if (supplier !== undefined) return artifact.includes(`QUOTE ${supplier} `) ? { ok: true } : { ok: false, reason: `no QUOTE for ${supplier}` };
  const pick = [...artifact.matchAll(/PICK (\w+)[^\n]*?lead=(\d+)d/g)].at(-1);
  if (pick === undefined) return { ok: false, reason: "no PICK line" };
  return Number(pick[2]) <= 14 ? { ok: true } : { ok: false, reason: `${pick[1]} delivers in ${pick[2]} days; the deadline is 14` };
};

function ids(): () => string { let n = 0; return () => `node-${++n}`; }

async function supplierTree(model: ReturnType<typeof scripted>, options: Partial<RunSocietyTreeOptions> = {}, rootDepth = 2): Promise<SocietyTreeResult> {
  return runSocietyTree(charter(ROOT_GOAL, rootDepth), CANDIDATES, { societyId: "root" }, {
    initialSubSocietyCharters: ["Acme", "Bolt"].map((n) => charter(`Quote supplier ${n}`, 1)),
    idGen: ids(),
    ...options,
    runtimeOptions: { decompositionProvider: model, workerProvider: model, maxPeerRounds: 0, ...options.runtimeOptions },
  });
}

describe("runSocietyTree childPolicy (F-TREE-03)", () => {
  it("failed-child: a parent whose own team completed is partial, not succeeded, when a delegated child team failed", async () => {
    const tree = await supplierTree(scripted({ failQuoteFor: ["Bolt"] }));
    const bolt = tree.rootResult.subResults.get("node-3")!;
    expect(bolt.succeeded).toBe(false);
    expect(tree.rootResult.runResult.status).toBe("completed");
    expect(tree.rootResult.succeeded).toBe(false);
    expect(tree.rootResult.terminationReason).toBe(
      `partial: 1 of 2 delegated child teams failed: node-3 ("Quote supplier Bolt": ${bolt.terminationReason})`
    );
    expect(tree.rootResult.failedChildren).toEqual([
      { nodeId: "node-3", goal: "Quote supplier Bolt", outcome: "failed", terminationReason: bolt.terminationReason },
    ]);
    expect(tree.rootNode.status).toBe("dissolved");
  });

  it("an escalated child (maxDepth exceeded) makes the parent partial and is listed with outcome escalated", async () => {
    const tree = await supplierTree(scripted(), { maxDepth: 0 });
    expect(tree.rootResult.succeeded).toBe(false);
    expect(tree.rootResult.failedChildren.map((child) => [child.nodeId, child.outcome])).toEqual([["node-2", "escalated"], ["node-3", "escalated"]]);
    expect(tree.rootResult.terminationReason).toMatch(/^partial: 2 of 2 delegated child teams failed: node-2 /);
  });

  it("a parent's verifyNode that passes without naming the failed child does not cover it", async () => {
    const tree = await supplierTree(scripted({ failQuoteFor: ["Bolt"] }), { verifyNode: checkAnswer });
    expect(tree.rootResult.succeeded).toBe(false);
    expect(tree.rootResult.failedChildren.map((child) => child.nodeId)).toEqual(["node-3"]);
    expect(tree.rootResult.failedChildren[0]!.coveredBy).toBeUndefined();
  });

  it("the parent's verifyNode covers a failed child explicitly: it sees failedChildren and names the child in coveredChildren", async () => {
    const seen: string[][] = [];
    const tree = await supplierTree(scripted({ failQuoteFor: ["Bolt"] }), {
      verifyNode: async (input) => {
        const verdict = await checkAnswer(input);
        if (input.failedChildren === undefined) return verdict;
        seen.push(input.failedChildren.map((child) => child.nodeId));
        // The root's own team tabulated Bolt's quote, so its check vouches for the failed Bolt team's goal.
        return input.artifact.includes("QUOTE Bolt ") ? { ...verdict, coveredChildren: input.failedChildren.map((child) => child.nodeId) } : verdict;
      },
    });
    expect(seen[0]).toEqual(["node-3"]);
    expect(tree.rootResult.succeeded).toBe(true);
    expect(tree.rootResult.terminationReason).toBe("succeeded");
    expect(tree.rootResult.failedChildren).toMatchObject([{ nodeId: "node-3", coveredBy: "verifyNode" }]);
  });

  it("a verifyNode that names a child but checked nothing (verified: false) does not cover it", async () => {
    const tree = await supplierTree(scripted({ failQuoteFor: ["Bolt"] }), {
      verifyNode: async (input) => ({ ok: true, verified: false, ...(input.failedChildren !== undefined ? { coveredChildren: input.failedChildren.map((c) => c.nodeId) } : {}) }),
    });
    expect(tree.rootResult.succeeded).toBe(false);
    expect(tree.rootResult.failedChildren[0]!.coveredBy).toBeUndefined();
  });

  it("a helper grown under the parent names the failed child in its charter and covers it when it succeeds", async () => {
    const tree = await supplierTree(scripted({ failQuoteFor: ["Bolt"], pickWrongFirst: true }), { verifyNode: checkAnswer }, 3);
    const helper = tree.rootNode.subSocieties.find((child) => child.charter.goal.startsWith("Resolve the unmet goal"))!;
    expect(helper.charter.goal).toContain('Delegated child teams that failed: node-3 ("Quote supplier Bolt").');
    expect(tree.rootResult.subResults.get(helper.id)!.succeeded).toBe(true);
    expect(tree.rootResult.succeeded).toBe(true);
    expect(tree.rootResult.failedChildren).toMatchObject([{ nodeId: "node-3", coveredBy: "helper", coveredByNodeId: helper.id }]);
  });

  it("childPolicy best-effort: a failed child does not stop the parent succeeding, and it is still listed", async () => {
    const tree = await supplierTree(scripted({ failQuoteFor: ["Bolt"] }), { childPolicy: "best-effort" });
    expect(tree.rootResult.succeeded).toBe(true);
    expect(tree.rootResult.terminationReason).toBe("succeeded");
    expect(tree.rootResult.failedChildren.map((child) => child.nodeId)).toEqual(["node-3"]);
  });

  it("every child succeeded: failedChildren is empty and the parent succeeds", async () => {
    const tree = await supplierTree(scripted());
    expect(tree.rootResult.succeeded).toBe(true);
    expect(tree.rootResult.failedChildren).toEqual([]);
  });

  it("refuses an unknown childPolicy before any provider work", async () => {
    const model = scripted();
    await expect(supplierTree(model, { childPolicy: "any" as unknown as "all" })).rejects.toThrow(/childPolicy must be "all" or "best-effort"/);
    expect(model.calls).toBe(0);
  });
});

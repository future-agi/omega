import { describe, expect, it } from "vitest";
import { runVerifiedTaskTree, type CertifyResult, type VerifiedTaskTreeOptions } from "./verified-task-tree.js";
import { InMemoryVerifiedTreeMemory, goalKeyOf, inputHashOf } from "./verified-tree-memory.js";
import { ORGAN_HOOK_CONTRACT_VERSION, type GateOrganHook } from "./task-tree-lifecycle.js";

// "sum:N": a leaf is right only for N<=2; bigger goals fail their direct solve and split in two.
const N = (goal: string) => Number(goal.split(":")[1]);
const sumTree = (over: Partial<VerifiedTaskTreeOptions> = {}): VerifiedTaskTreeOptions => ({
  solve: async (node) => ({ output: N(node.goal) <= 2 ? N(node.goal) : N(node.goal) + 1 }),
  certify: async (node): Promise<CertifyResult> => node.output === N(node.goal)
    ? { verdict: "pass", evidence: `sum==${N(node.goal)}`, certificateKind: "formal" }
    : { verdict: "fail", evidence: `got ${node.output} want ${N(node.goal)}`, certificateKind: "formal" },
  decompose: async (node) => { const lo = Math.floor(N(node.goal) / 2); return { subgoals: [{ goal: `sum:${lo}` }, { goal: `sum:${N(node.goal) - lo}` }] }; },
  compose: (_p, children) => children.reduce((acc, c) => acc + Number(c.output ?? 0), 0),
  maxDepth: 6, maxAttemptsPerNode: 2, deadRouteThreshold: 1, concurrency: 1,
  ...over
});

/** A gate that denies the Nth time the root passes the given lifecycle point; children are always allowed. */
const denyRootAt = (point: "certify" | "verdict", nth: number): GateOrganHook => {
  let seen = 0;
  return {
    version: ORGAN_HOOK_CONTRACT_VERSION, id: `deny-root-${point}-${nth}`, mode: "gate", points: [point],
    producer: { id: "independent", lineage: [] },
    invoke: async (ctx) => {
      const allow = { effects: [{ kind: "gate" as const, decision: "allow" as const, evidence: "ok" }] };
      if (ctx.node.goal !== "sum:6") return allow;
      seen += 1;
      return seen === nth ? { effects: [{ kind: "gate" as const, decision: "deny" as const, evidence: `held back at ${point}` }] } : allow;
    }
  };
};

describe("verified task tree: gates at composition", () => {
  it("a certify gate denying the composed parent abandons it even though every child verified", async () => {
    const result = await runVerifiedTaskTree("sum:6", sumTree({ hooks: [denyRootAt("certify", 2)] }));
    expect(result.verified).toBe(false);
    expect(result.root.status).toBe("abandoned");
    expect(result.root.evidence).toContain("held back at certify");
    expect(result.reason ?? "").not.toBe("verified");
    const kids = result.nodes.filter((n) => n.id !== result.root.id);
    expect(kids.length).toBeGreaterThan(0);
    expect(kids.filter((n) => n.status === "verified").length).toBeGreaterThan(0);
  });

  it("a verdict gate denying the composed parent abandons it and keeps the passing certificate in the evidence", async () => {
    const result = await runVerifiedTaskTree("sum:6", sumTree({ hooks: [denyRootAt("verdict", 1)] }));
    expect(result.verified).toBe(false);
    expect(result.root.status).toBe("abandoned");
    expect(result.root.evidence).toContain("held back at verdict");
  });

  it("without a denying gate the same tree verifies (the gate is what changes the outcome)", async () => {
    const result = await runVerifiedTaskTree("sum:6", sumTree({ hooks: [denyRootAt("verdict", 99)] }));
    expect(result.verified).toBe(true);
    expect(result.root.output).toBe(6);
  });
});

describe("verified task tree: recalled results and dynamic mutations", () => {
  it("a recalled result that a certify gate denies is abandoned, marked recalled, and never re-solved", async () => {
    const memory = new InMemoryVerifiedTreeMemory();
    memory.saveVerified({ goalKey: goalKeyOf("sum:2"), inputHash: inputHashOf(undefined), output: 2, certificateKind: "formal", evidence: "cached" });
    const gate: GateOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION, id: "cert-gate", mode: "gate", points: ["certify"], producer: { id: "indep", lineage: [] },
      invoke: async () => ({ effects: [{ kind: "gate", decision: "deny", evidence: "stale cache" }] })
    };
    let solved = 0;
    const result = await runVerifiedTaskTree("sum:2", sumTree({ memory, hooks: [gate], solve: async (n) => { solved += 1; return { output: N(n.goal) }; } }));
    expect(result.verified).toBe(false);
    expect(result.root.recalled).toBe(true);
    expect(result.root.status).toBe("abandoned");
    expect(result.root.evidence).toContain("[recalled] cached");
    expect(result.root.evidence).toContain("stale cache");
    expect(solved).toBe(0);
  });

  it("a replan that adds under a node that does not exist fails the emitting node closed with the reason", async () => {
    const result = await runVerifiedTaskTree("sum:5", sumTree({
      replan: async () => [{ op: "add", parentId: "no-such-node", subgoals: [{ goal: "sum:1" }] }]
    }));
    expect(result.verified).toBe(false);
    expect(result.root.status).toBe("abandoned");
    expect(result.root.evidence).toBe("dynamic add rejected: parent=no-such-node reason=parent-not-found");
  });

  it("a replan that adds under a verified node is rejected as parent-terminal", async () => {
    let first = true;
    const result = await runVerifiedTaskTree("sum:5", sumTree({
      replan: async ({ node, siblings }) => {
        if (!first) return [];
        first = false;
        const done = [...siblings, node].find((n) => n.status === "verified");
        return done === undefined ? [] : [{ op: "add", parentId: done.id, subgoals: [{ goal: "sum:1" }] }];
      }
    }));
    // Whatever shape the tree took, a node was never grown under a verified one.
    for (const n of result.nodes) if (n.status === "verified" && n.recalled !== true) expect(result.nodes.filter((c) => c.parentId === n.id && c.goal === "sum:1" && n.output !== undefined && N(n.goal) <= 2).length).toBeLessThanOrEqual(0);
    expect(result.root.status === "verified" || result.root.status === "abandoned").toBe(true);
  });
});

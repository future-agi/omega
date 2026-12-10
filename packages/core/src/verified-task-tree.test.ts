import { describe, it, expect } from "vitest";
import {
  runVerifiedTaskTree, decideAfterCertify, findTaskNode, pruneTaskSubtree, reviseTaskNode,
  type CertifyResult, type VerifiedTaskTreeOptions, type TaskNode,
} from "./verified-task-tree.js";
import { RouteController } from "./route-control.js";
import { InMemoryVerifiedTreeMemory, goalKeyOf, inputHashOf } from "./verified-tree-memory.js";
import {
  ORGAN_HOOK_CONTRACT_VERSION,
  type GateOrganHook,
  type ObserveOrganHook,
  type OrganHookEvent,
} from "./task-tree-lifecycle.js";

// Scenario: goal "sum:N". A leaf can be solved DIRECTLY only when N<=2 (returns N, certifies pass). For N>2 the
// direct solve returns the WRONG value (N+1) so its certificate fails → the route dies → the node DECOMPOSES into
// sum:floor(N/2) + sum:ceil(N/2). The composition certificate checks the children sum to N. This exercises
// proof-gating, fail-closed, decompose-on-dead-route, parallel children, composition, and rollup — all by EXECUTION.
const N = (goal: string) => Number(goal.split(":")[1]);

function scenario(over: Partial<VerifiedTaskTreeOptions> = {}): VerifiedTaskTreeOptions {
  return {
    solve: async (node) => ({ output: N(node.goal) <= 2 ? N(node.goal) : N(node.goal) + 1 }),
    certify: async (node): Promise<CertifyResult> =>
      node.output === N(node.goal)
        ? { verdict: "pass", evidence: `sum==${N(node.goal)}`, certificateKind: "formal" }
        : { verdict: "fail", evidence: `got ${node.output} want ${N(node.goal)}`, certificateKind: "formal" },
    decompose: async (node) => {
      const n = N(node.goal); const lo = Math.floor(n / 2);
      return { subgoals: [{ goal: `sum:${lo}` }, { goal: `sum:${n - lo}` }] };
    },
    compose: (_p, children) => children.reduce((acc, c) => acc + Number(c.output ?? 0), 0),
    maxDepth: 8, maxAttemptsPerNode: 3, deadRouteThreshold: 2,
    ...over,
  };
}

describe("verified-task-tree (proof-gated verified decomposition)", () => {
  it("solves a hard goal by decomposing into verifiable leaves and composing (root verified)", async () => {
    const r = await runVerifiedTaskTree("sum:10", scenario());
    expect(r.verified).toBe(true);
    expect(r.root.output).toBe(10);
    expect(r.root.status).toBe("verified");
    // it actually decomposed (didn't solve sum:10 directly) and produced leaves
    expect(r.root.childIds.length).toBeGreaterThan(0);
    expect(r.nodes.some((n) => n.goal === "sum:1" || n.goal === "sum:2")).toBe(true);
  });

  it("PROOF-GATED: a directly-solvable leaf completes only when its certificate passes", async () => {
    const r = await runVerifiedTaskTree("sum:2", scenario());
    expect(r.verified).toBe(true);
    expect(r.root.output).toBe(2);
    expect(r.root.childIds.length).toBe(0); // verified directly, no decomposition needed
  });

  it("FAIL-CLOSED: an INSUFFICIENT certificate never completes — it forces decomposition", async () => {
    let leafInsufficient = 0;
    const r = await runVerifiedTaskTree("sum:4", scenario({
      // Always return INSUFFICIENT for the top node's first solves; pass small leaves. Insufficient must NOT pass.
      certify: async (node): Promise<CertifyResult> => {
        if (N(node.goal) > 2 && node.childIds.length === 0) { leafInsufficient += 1; return { verdict: "insufficient", evidence: "cannot verify directly", certificateKind: "none" }; }
        return node.output === N(node.goal) ? { verdict: "pass", evidence: "ok", certificateKind: "formal" } : { verdict: "fail", evidence: "no", certificateKind: "formal" };
      },
    }));
    expect(leafInsufficient).toBeGreaterThan(0); // it WAS insufficient at least once
    expect(r.verified).toBe(true); // and it still solved — by decomposing, never by accepting the insufficient leaf
    expect(r.root.childIds.length).toBeGreaterThan(0);
  });

  it("COMPOSITION CHECK: children verify but a wrong composition is REJECTED (valid steps, wrong tree)", async () => {
    const r = await runVerifiedTaskTree("sum:6", scenario({
      compose: (_p, children) => children.reduce((a, c) => a + Number(c.output ?? 0), 0) - 1, // sabotage the rollup
    }));
    expect(r.verified).toBe(false); // composition certificate catches it; root not verified
    expect(r.root.status).toBe("abandoned");
  });

  it("MEMORY: a previously-verified result is recalled, not re-solved", async () => {
    const memory = new InMemoryVerifiedTreeMemory();
    memory.saveVerified({ goalKey: goalKeyOf("sum:10"), inputHash: inputHashOf(undefined), output: 10, certificateKind: "formal", evidence: "cached" });
    let solveCalls = 0;
    const r = await runVerifiedTaskTree("sum:10", scenario({ memory, solve: async (n) => { solveCalls += 1; return { output: N(n.goal) }; } }));
    expect(r.verified).toBe(true);
    expect(r.root.recalled).toBe(true);
    expect(r.root.output).toBe(10);
    expect(solveCalls).toBe(0); // recall short-circuited the solve entirely
  });

  it("checks a recalled result again, and solves the node when the check fails", async () => {
    const memory = new InMemoryVerifiedTreeMemory();
    let checks = 0;
    const total = async (basket: number[]) => {
      const expected = basket.reduce((sum, value) => sum + value, 0);
      let solves = 0;
      const events: string[] = [];
      const result = await runVerifiedTaskTree("Total the basket", {
        memory,
        onEvent: (event) => events.push(event.kind),
        solve: async () => { solves += 1; return { output: expected }; },
        certify: async (node) => {
          checks += 1;
          return { verdict: node.output === expected ? "pass" : "fail", evidence: `recomputed ${expected}`, certificateKind: "execute" };
        },
        decompose: async () => ({ subgoals: [] })
      });
      return { total: result.root.output, recalled: result.root.recalled === true, verified: result.verified, solves, events };
    };
    expect(await total([2, 3])).toMatchObject({ total: 5, recalled: false, verified: true, solves: 1 });
    expect(checks).toBe(1);
    const same = await total([1, 4]);
    expect(same).toMatchObject({ total: 5, recalled: true, verified: true, solves: 0 });
    expect(checks).toBe(2);
    const changed = await total([4, 4]);
    expect(changed).toMatchObject({ total: 8, recalled: false, verified: true, solves: 1 });
    expect(changed.events).toEqual(expect.arrayContaining(["recall", "recall_rejected", "verified"]));
    expect(checks).toBe(4);
  });

  it("re-runs independent verdict gates before accepting recalled memory", async () => {
    const memory = new InMemoryVerifiedTreeMemory();
    memory.saveVerified({
      goalKey: goalKeyOf("sum:10"),
      inputHash: inputHashOf(undefined),
      output: 10,
      certificateKind: "formal",
      evidence: "cached"
    });
    const gate: GateOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "freshness-gate",
      mode: "gate",
      points: ["verdict"],
      producer: { id: "independent-verifier", lineage: [] },
      invoke: async () => ({ effects: [{ kind: "gate", decision: "deny", evidence: "cache expired" }] })
    };
    let solveCalls = 0;

    const result = await runVerifiedTaskTree("sum:10", scenario({
      memory,
      hooks: [gate],
      solve: async (node) => { solveCalls += 1; return { output: N(node.goal) }; }
    }));

    expect(result.verified).toBe(false);
    expect(result.root.recalled).toBe(true);
    expect(result.root.status).toBe("abandoned");
    expect(result.root.evidence).toContain("cache expired");
    expect(solveCalls).toBe(0);
    expect(result.lifecycleEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ organId: gate.id, point: "verdict", kind: "activated" }),
      expect.objectContaining({ organId: gate.id, point: "verdict", kind: "completed" })
    ]));
  });

  it("SOCIETY: independent sibling nodes are dispatched CONCURRENTLY (bounded)", async () => {
    let inFlight = 0, maxInFlight = 0;
    const r = await runVerifiedTaskTree("sum:8", scenario({
      concurrency: 4,
      solve: async (node) => {
        inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((res) => setTimeout(res, 5));
        inFlight -= 1;
        return { output: N(node.goal) <= 2 ? N(node.goal) : N(node.goal) + 1 };
      },
    }));
    expect(r.verified).toBe(true);
    expect(maxInFlight).toBeGreaterThan(1); // genuine parallel dispatch of sibling nodes
  });

  it("can serialize an unsafe sibling batch via concurrencyOf even when global concurrency is high", async () => {
    let inFlight = 0, maxInFlight = 0;
    const r = await runVerifiedTaskTree("sum:8", scenario({
      concurrency: 4,
      concurrencyOf: () => 1,
      solve: async (node) => {
        inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((res) => setTimeout(res, 5));
        inFlight -= 1;
        return { output: N(node.goal) <= 2 ? N(node.goal) : N(node.goal) + 1 };
      },
    }));
    expect(r.verified).toBe(true);
    expect(maxInFlight).toBe(1);
  });
});

describe("decideAfterCertify (the decision framework — pure control, not a prompt)", () => {
  const ev = "evidence";
  it("PASS completes", () => {
    expect(decideAfterCertify({ verdict: "pass", evidence: ev, certificateKind: "execute" }, new RouteController(), true, ev).kind).toBe("complete");
  });
  it("INSUFFICIENT decomposes when it can, abandons (fail-closed) at the leaf limit", () => {
    expect(decideAfterCertify({ verdict: "insufficient", evidence: ev, certificateKind: "none" }, new RouteController(), true, ev).kind).toBe("decompose");
    expect(decideAfterCertify({ verdict: "insufficient", evidence: ev, certificateKind: "none" }, new RouteController(), false, ev).kind).toBe("abandon");
  });
  it("FAIL retries, then decomposes once the route is dead", () => {
    const route = new RouteController({ deadRouteThreshold: 2 });
    const cert: CertifyResult = { verdict: "fail", evidence: ev, certificateKind: "formal" };
    expect(decideAfterCertify(cert, route, true, ev).kind).toBe("retry"); // 1st fail
    expect(decideAfterCertify(cert, route, true, ev).kind).toBe("decompose"); // 2nd fail → dead → reroute=decompose
  });
});

describe("dynamic tree CRUD primitives (pure)", () => {
  const tree = (): TaskNode[] => ([
    { id: "r", goal: "root", depth: 0, status: "decomposed", attempts: 1, childIds: ["a", "b"] },
    { id: "a", goal: "A", depth: 1, parentId: "r", status: "pending", attempts: 0, childIds: ["a1"] },
    { id: "a1", goal: "A1", depth: 2, parentId: "a", status: "pending", attempts: 0, childIds: [] },
    { id: "b", goal: "B", depth: 1, parentId: "r", status: "verified", attempts: 1, output: 1, childIds: [] },
  ]);
  it("READ: findTaskNode", () => {
    expect(findTaskNode(tree(), "a")?.goal).toBe("A");
    expect(findTaskNode(tree(), "zz")).toBeUndefined();
  });
  it("DELETE: pruneTaskSubtree marks the node + all descendants, leaves others", () => {
    const t = tree();
    expect(pruneTaskSubtree(t, "a").sort()).toEqual(["a", "a1"]);
    expect(findTaskNode(t, "a")?.status).toBe("pruned");
    expect(findTaskNode(t, "a1")?.status).toBe("pruned");
    expect(findTaskNode(t, "b")?.status).toBe("verified"); // untouched
  });
  it("UPDATE: reviseTaskNode re-aims a pending node (resets it); no-ops on a verified node", () => {
    const t = tree();
    expect(reviseTaskNode(t, "a", "A-revised")).toBe(true);
    expect(findTaskNode(t, "a")?.goal).toBe("A-revised");
    expect(findTaskNode(t, "a")?.status).toBe("pending");
    expect(reviseTaskNode(t, "b", "B-revised")).toBe(false); // verified ⇒ not revisable
    expect(findTaskNode(t, "b")?.goal).toBe("B");
  });
});

describe("dynamic tree — discoveries / replan / reorganize (CRUD on the LIVE tree)", () => {
  it("CREATE via discovery: a mid-solve discovery adds sub-steps and the node decomposes dynamically (not via decompose())", async () => {
    let decomposeCalls = 0;
    const r = await runVerifiedTaskTree("task", {
      solve: async (node) => node.goal === "task"
        ? { output: "plan", discoveries: [{ op: "add", parentId: node.id, subgoals: [{ goal: "A" }, { goal: "B" }] }] }
        : { output: node.goal },
      certify: async () => ({ verdict: "pass", evidence: "ok", certificateKind: "formal" }),
      decompose: async () => { decomposeCalls += 1; return { subgoals: [] }; },
      maxDepth: 2, maxAttemptsPerNode: 1, concurrency: 1,
    });
    expect(r.verified).toBe(true);
    expect(decomposeCalls).toBe(0);            // the DISCOVERY drove the split, not decompose()
    expect(r.root.childIds.length).toBe(2);
    expect(r.nodes.some((n) => n.goal === "A")).toBe(true);
  });

  it("CREATE via replan: a NON-pass certificate triggers replan that grows a corrective sub-step", async () => {
    const r = await runVerifiedTaskTree("root", {
      solve: async (node) => ({ output: node.goal }),
      certify: async (node) => (node.goal === "root" && node.childIds.length === 0)
        ? { verdict: "fail", evidence: "needs a step", certificateKind: "formal" }   // direct attempt fails
        : { verdict: "pass", evidence: "ok", certificateKind: "formal" },             // leaf + composition pass
      decompose: async () => ({ subgoals: [] }),                                       // static decompose gives nothing
      replan: async ({ node, verdict }) => verdict !== "pass" && node.goal === "root"
        ? [{ op: "add", parentId: node.id, subgoals: [{ goal: "corrective-step" }] }]
        : [],
      maxDepth: 2, maxAttemptsPerNode: 1,
    });
    expect(r.verified).toBe(true);
    expect(r.nodes.some((n) => n.goal === "corrective-step")).toBe(true); // replan grew the tree
  });

  it("fails closed when a discovery adds beneath an already-dispatched ancestor", async () => {
    const events: { readonly kind: string; readonly detail?: string }[] = [];
    const r = await runVerifiedTaskTree("root", {
      solve: async (node) => node.goal === "child"
        ? {
          output: "child",
          discoveries: [{
            op: "add",
            parentId: node.parentId ?? "missing",
            subgoals: [{ goal: "orphaned-late-child" }],
          }],
        }
        : { output: node.goal },
      certify: async (node) => node.goal === "root" && node.childIds.length === 0
        ? { verdict: "insufficient", evidence: "split root", certificateKind: "none" }
        : { verdict: "pass", evidence: "ok", certificateKind: "formal" },
      decompose: async (node) => ({ subgoals: node.goal === "root" ? [{ goal: "child" }] : [] }),
      maxDepth: 2,
      maxAttemptsPerNode: 1,
      concurrency: 1,
      onEvent: (event) => events.push(event),
    });

    expect(r.verified).toBe(false);
    expect(r.root.status).toBe("abandoned");
    expect(r.nodes.some((node) => node.goal === "orphaned-late-child")).toBe(false);
    expect(r.nodes.some((node) => node.status === "pending")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      kind: "tree_add_rejected",
      detail: expect.stringContaining("reason=parent-lifecycle-started"),
    }));
  });

  it("treats a pending node inside pre-solve as already started", async () => {
    let targetId = "";
    let targetStatusAtPreSolve: TaskNode["status"] | undefined;
    let signalTargetStarted!: () => void;
    let releaseTarget!: () => void;
    const targetStarted = new Promise<void>((resolve) => { signalTargetStarted = resolve; });
    const targetRelease = new Promise<void>((resolve) => { releaseTarget = resolve; });
    const events: { readonly kind: string; readonly detail?: string }[] = [];
    const observer: ObserveOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "pre-solve-blocker",
      mode: "observe",
      points: ["pre-solve"],
      producer: { id: "test-observer", lineage: [] },
      invoke: async (context) => {
        if (context.node.goal !== "target") return { effects: [] };
        targetId = context.node.id;
        targetStatusAtPreSolve = context.node.status;
        signalTargetStarted();
        await targetRelease;
        return { effects: [] };
      },
    };
    const r = await runVerifiedTaskTree("root", {
      solve: async (node) => {
        if (node.goal !== "mutator") return { output: node.goal };
        await targetStarted;
        setTimeout(releaseTarget, 10);
        return {
          output: "mutator",
          discoveries: [{ op: "add", parentId: targetId, subgoals: [{ goal: "late-child" }] }],
        };
      },
      certify: async (node) => node.goal === "root" && node.childIds.length === 0
        ? { verdict: "insufficient", evidence: "split root", certificateKind: "none" }
        : { verdict: "pass", evidence: "ok", certificateKind: "formal" },
      decompose: async (node) => ({
        subgoals: node.goal === "root" ? [{ goal: "mutator" }, { goal: "target" }] : [],
      }),
      hooks: [observer],
      maxDepth: 2,
      maxAttemptsPerNode: 1,
      concurrency: 2,
      onEvent: (event) => events.push(event),
    });

    expect(targetStatusAtPreSolve).toBe("pending");
    expect(r.verified).toBe(false);
    expect(r.nodes.some((node) => node.goal === "late-child")).toBe(false);
    expect(r.nodes.some((node) => node.status === "pending")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      kind: "tree_add_rejected",
      detail: expect.stringContaining("reason=parent-lifecycle-started"),
    }));
  });

  it("processes children added beneath a genuinely undispatched pending parent", async () => {
    let targetId = "";
    const solvedGoals: string[] = [];
    const r = await runVerifiedTaskTree("root", {
      solve: async (node) => {
        solvedGoals.push(node.goal);
        return node.goal === "mutator"
          ? {
            output: "mutator",
            discoveries: [{ op: "add", parentId: targetId, subgoals: [{ goal: "staged-child" }] }],
          }
          : { output: node.goal };
      },
      certify: async (node) => node.goal === "root" && node.childIds.length === 0
        ? { verdict: "insufficient", evidence: "split root", certificateKind: "none" }
        : { verdict: "pass", evidence: "ok", certificateKind: "formal" },
      decompose: async (node) => ({
        subgoals: node.goal === "root" ? [{ goal: "mutator" }, { goal: "target" }] : [],
      }),
      reorganize: ({ nodes }) => {
        targetId = nodes.find((node) => node.goal === "target")?.id ?? targetId;
      },
      maxDepth: 2,
      maxAttemptsPerNode: 1,
      concurrency: 1,
    });

    expect(r.verified).toBe(true);
    expect(solvedGoals).toContain("staged-child");
    expect(solvedGoals).not.toContain("target");
    expect(r.nodes.find((node) => node.goal === "staged-child")?.status).toBe("verified");
    expect(r.nodes.every((node) => node.status === "verified" || node.status === "pruned")).toBe(true);
  });

  it("REORGANIZE + DELETE: after a discovery, reorganize re-assigns a team and prunes a redundant node; root verifies on the live child", async () => {
    let reorgCalls = 0;
    const r = await runVerifiedTaskTree("task", {
      solve: async (node) => node.goal === "task"
        ? { output: "plan", discoveries: [{ op: "add", parentId: node.id, subgoals: [{ goal: "A" }, { goal: "B-redundant" }] }] }
        : { output: node.goal },
      certify: async () => ({ verdict: "pass", evidence: "ok", certificateKind: "formal" }),
      decompose: async () => ({ subgoals: [] }),
      reorganize: ({ nodes }) => {
        reorgCalls += 1;
        for (const n of nodes) {
          if (n.goal === "A" && n.assignee === undefined) n.assignee = "team-alpha"; // form a team for the new node
          if (n.goal === "B-redundant" && n.status === "pending") pruneTaskSubtree(nodes, n.id); // free the team / prune
        }
      },
      maxDepth: 2, maxAttemptsPerNode: 1, concurrency: 1,
    });
    expect(r.verified).toBe(true);
    expect(reorgCalls).toBeGreaterThan(0);                                  // reorganize fired on the mutation
    expect(r.nodes.find((n) => n.goal === "A")?.assignee).toBe("team-alpha"); // re-assigned a team
    expect(r.nodes.find((n) => n.goal === "B-redundant")?.status).toBe("pruned"); // pruned (DELETE)
    expect(r.nodes.find((n) => n.goal === "A")?.status).toBe("verified");   // root composed over the LIVE child only
  });

  it("a pruned node is SKIPPED, never counted as a failure (fail-closed stays intact for real failures)", async () => {
    // pre-prune a child before it's processed (via reorganize on the parent's split); the sibling still carries the root.
    const r = await runVerifiedTaskTree("task", {
      solve: async (node) => node.goal === "task"
        ? { output: "plan", discoveries: [{ op: "add", parentId: node.id, subgoals: [{ goal: "keep" }, { goal: "drop" }] }] }
        : { output: node.goal },
      certify: async () => ({ verdict: "pass", evidence: "ok", certificateKind: "formal" }),
      decompose: async () => ({ subgoals: [] }),
      reorganize: ({ nodes }) => { const d = nodes.find((n) => n.goal === "drop" && n.status === "pending"); if (d) pruneTaskSubtree(nodes, d.id); },
      maxDepth: 2, maxAttemptsPerNode: 1, concurrency: 1,
    });
    expect(r.verified).toBe(true); // the pruned "drop" did not fail the root
    expect(r.nodes.find((n) => n.goal === "drop")?.status).toBe("pruned");
  });
});

describe("verified task tree lifecycle and bounded pre-solve fan-out", () => {
  it("bounds an adversarial 100-child decomposition and uses the existing child/composition traversal", async () => {
    let solveCalls = 0;
    let decomposeCalls = 0;
    const result = await runVerifiedTaskTree("root", {
      solve: async (node) => { solveCalls += 1; return { output: node.goal }; },
      certify: async (node) => ({
        verdict: node.depth > 0 || Array.isArray(node.output) ? "pass" : "fail",
        evidence: "checked",
        certificateKind: "formal",
      }),
      decompose: async () => {
        decomposeCalls += 1;
        return {
          subgoals: Array.from({ length: 100 }, (_, index) => ({
            goal: `child-${index}`,
            independent: true,
            scope: [`scope-${index}`],
          })),
        };
      },
      fanOut: { decide: async () => ({ kind: "fan-out", reason: "parallelizable root" }) },
      maxDepth: 2,
      maxAttemptsPerNode: 1,
    });

    expect(result.verified).toBe(true);
    expect(result.treeId).toBe(result.root.id);
    expect(result.runId).toMatch(new RegExp(`^task-tree:${result.root.id}:`));
    expect(result.nodes).toHaveLength(5);
    expect(result.root.childIds).toHaveLength(4);
    expect(result.nodes.slice(1).map((node) => node.goal)).toEqual([
      "child-0", "child-1", "child-2", "child-3",
    ]);
    expect(result.nodes.slice(1).every((node) => node.fanOut?.independent === true)).toBe(true);
    expect(solveCalls).toBe(4); // root skipped solve; admitted children used processNode
    expect(decomposeCalls).toBe(1);
  });

  it("runs disjoint scopes concurrently but serializes shared scopes", async () => {
    const maxInFlightFor = async (scopes: readonly string[]): Promise<number> => {
      let inFlight = 0;
      let maxInFlight = 0;
      await runVerifiedTaskTree("root", {
        solve: async (node) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          return { output: node.goal };
        },
        certify: async () => ({ verdict: "pass", evidence: "ok", certificateKind: "formal" }),
        decompose: async () => ({ subgoals: scopes.map((scope, index) => ({
          goal: `child-${index}`,
          independent: true,
          scope: [scope],
        })) }),
        fanOut: { decide: () => ({ kind: "fan-out" }) },
        concurrency: 4,
        maxDepth: 2,
        maxAttemptsPerNode: 1,
      });
      return maxInFlight;
    };

    expect(await maxInFlightFor(["a", "b"])).toBe(2);
    expect(await maxInFlightFor(["shared", "shared"])).toBe(1);
  });

  it("emits a complete, sequenced hook audit with run/tree/node identity", async () => {
    const observedPoints: string[] = [];
    const events: OrganHookEvent[] = [];
    const observer: ObserveOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "audit-observer",
      mode: "observe",
      points: ["pre-solve", "post-solve", "certify", "verdict", "complete"],
      producer: { id: "audit", lineage: ["audit-family"] },
      invoke: (context) => {
        observedPoints.push(context.point);
        return { effects: [{ kind: "evidence", evidence: `saw:${context.point}` }] };
      },
    };

    const result = await runVerifiedTaskTree("audited", {
      solve: async () => ({ output: "done", producer: { id: "solver", lineage: ["solver-family"] } }),
      certify: async () => ({ verdict: "pass", evidence: "pass", certificateKind: "formal" }),
      decompose: async () => ({ subgoals: [] }),
      hooks: [observer],
      runId: "run-7",
      treeId: "tree-7",
      onLifecycleEvent: (event) => events.push(event),
    });

    expect(result.verified).toBe(true);
    expect(observedPoints).toEqual(["pre-solve", "post-solve", "certify", "verdict", "complete"]);
    expect(events.map((event) => event.kind)).toEqual([
      "activated", "completed",
      "activated", "completed",
      "activated", "completed",
      "activated", "completed",
      "activated", "completed",
    ]);
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(events.every((event) =>
      event.runId === "run-7"
      && event.treeId === "tree-7"
      && event.rootNodeId === result.root.id
      && event.nodeId === result.root.id
      && event.durationMs >= 0
    )).toBe(true);
    expect(result.lifecycleEvents).toEqual(events);
  });

  it("keeps observer failure neutral while recording failure evidence", async () => {
    const ports = {
      solve: async () => ({ output: "done" as const }),
      certify: async () => ({ verdict: "pass" as const, evidence: "pass", certificateKind: "formal" as const }),
      decompose: async () => ({ subgoals: [] }),
    };
    const baseline = await runVerifiedTaskTree("same", ports);
    const failingObserver: ObserveOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "failing-observer",
      mode: "observe",
      points: ["pre-solve"],
      producer: { id: "observer", lineage: ["observer-family"] },
      invoke: () => { throw new Error("observer unavailable"); },
    };
    const withObserver = await runVerifiedTaskTree("same", { ...ports, hooks: [failingObserver] });
    const { lifecycleEvents, runId, treeId, ...treeWithoutExtensions } = withObserver;

    expect(runId).toBeDefined();
    expect(treeId).toBe(withObserver.root.id);
    expect(JSON.stringify(treeWithoutExtensions)).toBe(JSON.stringify(baseline));
    expect(lifecycleEvents?.map((event) => event.kind)).toEqual(["activated", "failed"]);
    expect(lifecycleEvents?.[1]).toMatchObject({ evidence: "observer unavailable", reason: "hook-failure" });
  });

  it("fails closed when an independent verdict gate denies", async () => {
    const gate: GateOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "quality-gate",
      mode: "gate",
      points: ["verdict"],
      producer: { id: "verifier", lineage: ["verifier-family"] },
      invoke: async () => ({ effects: [{ kind: "gate", decision: "deny", evidence: "held-out mismatch" }] }),
    };
    const result = await runVerifiedTaskTree("gated", {
      solve: async () => ({ output: "done", producer: { id: "solver", lineage: ["solver-family"] } }),
      certify: async () => ({ verdict: "pass", evidence: "local pass", certificateKind: "formal" }),
      decompose: async () => ({ subgoals: [] }),
      hooks: [gate],
    });

    expect(result.verified).toBe(false);
    expect(result.root.status).toBe("abandoned");
    expect(result.lifecycleEvents?.map((event) => event.kind)).toEqual(["activated", "completed"]);
    expect(result.lifecycleEvents?.[1]?.effects).toContainEqual({
      kind: "gate", decision: "deny", evidence: "held-out mismatch",
    });
  });

  it("fails closed before certification when a certify gate invocation fails", async () => {
    let certifyCalls = 0;
    const gate: GateOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "unavailable-gate",
      mode: "gate",
      points: ["certify"],
      producer: { id: "verifier", lineage: ["verifier-family"] },
      invoke: async () => { throw new Error("gate unavailable"); },
    };
    const result = await runVerifiedTaskTree("gated", {
      solve: async () => ({ output: "done", producer: { id: "solver", lineage: ["solver-family"] } }),
      certify: async () => {
        certifyCalls += 1;
        return { verdict: "pass", evidence: "local pass", certificateKind: "formal" };
      },
      decompose: async () => ({ subgoals: [] }),
      hooks: [gate],
    });

    expect(result.verified).toBe(false);
    expect(certifyCalls).toBe(0);
    expect(result.lifecycleEvents?.map((event) => event.kind)).toEqual(["activated", "failed"]);
    expect(result.lifecycleEvents?.[1]).toMatchObject({ evidence: "gate unavailable", reason: "hook-failure" });
  });

  it("rejects a producer-self gate without invoking it", async () => {
    let invocations = 0;
    const gate: GateOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "self-gate",
      mode: "gate",
      points: ["verdict"],
      producer: { id: "reviewer", lineage: ["shared-producer"] },
      invoke: async () => {
        invocations += 1;
        return { effects: [{ kind: "gate", decision: "allow", evidence: "self-approved" }] };
      },
    };
    const result = await runVerifiedTaskTree("self-gated", {
      solve: async () => ({ output: "done", producer: { id: "solver", lineage: ["shared-producer"] } }),
      certify: async () => ({ verdict: "pass", evidence: "local pass", certificateKind: "formal" }),
      decompose: async () => ({ subgoals: [] }),
      hooks: [gate],
    });

    expect(result.verified).toBe(false);
    expect(invocations).toBe(0);
    expect(result.lifecycleEvents).toHaveLength(1);
    expect(result.lifecycleEvents?.[0]).toMatchObject({
      kind: "skipped",
      reason: "producer-lineage-conflict",
      organId: "self-gate",
      point: "verdict",
    });
  });

  it("generates isolated run ids when the same explicit tree id is reused", async () => {
    const observer: ObserveOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "identity-observer",
      mode: "observe",
      points: ["pre-solve"],
      producer: { id: "observer", lineage: [] },
      invoke: () => ({ effects: [] }),
    };
    const run = () => runVerifiedTaskTree("identity", {
      solve: async () => ({ output: "done" }),
      certify: async () => ({ verdict: "pass" as const, evidence: "pass", certificateKind: "formal" as const }),
      decompose: async () => ({ subgoals: [] }),
      treeId: "reused-tree",
      hooks: [observer],
    });

    const first = await run();
    const second = await run();
    const firstRunId = first.lifecycleEvents?.[0]?.runId;
    const secondRunId = second.lifecycleEvents?.[0]?.runId;
    expect(firstRunId).toMatch(/^task-tree:reused-tree:/);
    expect(secondRunId).toMatch(/^task-tree:reused-tree:/);
    expect(firstRunId).not.toBe(secondRunId);
    expect(first.root.id).toBe("n1");
    expect(second.root.id).toBe("n1");
  });

  it("threads an injected clock into lifecycle durations and deadline skips", async () => {
    const durationObserver: ObserveOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "duration-observer",
      mode: "observe",
      points: ["pre-solve"],
      producer: { id: "duration", lineage: [] },
      invoke: () => ({ effects: [] }),
    };
    const expiredObserver: ObserveOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "expired-observer",
      mode: "observe",
      points: ["pre-solve"],
      producer: { id: "expired", lineage: [] },
      budget: { deadlineAt: 100 },
      invoke: () => ({ effects: [] }),
    };
    const times = [20, 27, 100];
    const result = await runVerifiedTaskTree("timed", {
      solve: async () => ({ output: "done" }),
      certify: async () => ({ verdict: "pass", evidence: "pass", certificateKind: "formal" }),
      decompose: async () => ({ subgoals: [] }),
      hooks: [durationObserver, expiredObserver],
      runId: "timed-run",
      now: () => times.shift() ?? 100,
    });

    expect(result.verified).toBe(true);
    expect(result.lifecycleEvents?.[1]).toMatchObject({
      kind: "completed",
      organId: "duration-observer",
      durationMs: 7,
    });
    expect(result.lifecycleEvents?.[2]).toMatchObject({
      kind: "skipped",
      organId: "expired-observer",
      durationMs: 0,
      budgetReason: "deadline-exceeded",
    });
  });

  // The plain result carries the usage of every node and of the run (F-TREE-02); nothing else is added to it.
  it("preserves the legacy result and TreeEvent bytes when lifecycle/fan-out are absent", async () => {
    const events: unknown[] = [];
    const result = await runVerifiedTaskTree("legacy", {
      solve: async () => ({ output: "done" }),
      certify: async () => ({ verdict: "pass", evidence: "pass", certificateKind: "formal" }),
      decompose: async () => ({ subgoals: [] }),
      onEvent: (event) => events.push(event),
    });

    expect(JSON.stringify(result)).toBe(
      "{\"verified\":true,\"root\":{\"id\":\"n1\",\"goal\":\"legacy\",\"depth\":0,\"status\":\"verified\",\"attempts\":1,\"childIds\":[],\"usage\":{\"calls\":2,\"tokens\":0},\"output\":\"done\",\"evidence\":\"pass\",\"certificateKind\":\"formal\"},\"nodes\":[{\"id\":\"n1\",\"goal\":\"legacy\",\"depth\":0,\"status\":\"verified\",\"attempts\":1,\"childIds\":[],\"usage\":{\"calls\":2,\"tokens\":0},\"output\":\"done\",\"evidence\":\"pass\",\"certificateKind\":\"formal\"}],\"usage\":{\"calls\":2,\"tokens\":0,\"nodes\":1}}",
    );
    expect(events).toEqual([
      { kind: "enter", nodeId: "n1", goal: "legacy", detail: "depth=0" },
      { kind: "certify", nodeId: "n1", goal: "legacy", detail: "verdict=pass kind=formal" },
      { kind: "verified", nodeId: "n1", goal: "legacy" },
    ]);
  });
});

import { describe, expect, it } from "vitest";
import {
  DEFAULT_FAN_OUT_POLICY,
  FAN_OUT_POLICY_CONTRACT_VERSION,
  ORGAN_HOOK_CONTRACT_VERSION,
  createTaskLifecycleRunner,
  decideFanOut,
  producerLineagesOverlap,
  resolveFanOutPolicy,
  validateOrganHook,
  type FanOutChild,
  type GateOrganHook,
  type ObserveOrganHook,
  type OrganHook,
  type TaskLifecycleNode,
} from "./task-tree-lifecycle.js";

const child = (index: number, scope = `scope-${index}`): FanOutChild => ({
  goal: `child-${index}`,
  independent: true,
  scope: [scope],
  resources: { units: 1 },
});

describe("FanOutPolicy", () => {
  it("ships bounded Codex-style defaults with explicit resource/deadline policy", () => {
    expect(DEFAULT_FAN_OUT_POLICY).toEqual({
      version: FAN_OUT_POLICY_CONTRACT_VERSION,
      maxDepth: 1,
      maxChildren: 4,
      maxConcurrency: 4,
      requireIndependent: true,
      requireDisjointScopes: true,
      resourceBudget: {},
      deadline: { minRemainingMs: 0 },
    });
  });

  it("bounds an adversarial 100-child proposal to four children and four workers", () => {
    const decision = decideFanOut({
      depth: 0,
      proposal: { children: Array.from({ length: 100 }, (_, index) => child(index)) },
    });

    expect(decision).toMatchObject({
      kind: "fan-out",
      reason: "bounded",
      concurrency: 4,
      parallel: true,
      proposedChildren: 100,
      rejectedChildren: 96,
    });
    expect(decision.kind === "fan-out" ? decision.children.map((item) => item.goal) : []).toEqual([
      "child-0", "child-1", "child-2", "child-3",
    ]);
  });

  it("parallelizes only explicit independent children with pairwise-disjoint scopes", () => {
    const disjoint = decideFanOut({
      depth: 0,
      proposal: { children: [child(0, "a"), child(1, "b")] },
    });
    const shared = decideFanOut({
      depth: 0,
      proposal: { children: [child(0, "shared"), child(1, "shared")] },
    });
    const dependent = decideFanOut({
      depth: 0,
      proposal: { children: [child(0), { ...child(1), independent: false }] },
    });

    expect(disjoint).toMatchObject({ kind: "fan-out", parallel: true, concurrency: 2 });
    expect(shared).toMatchObject({ kind: "fan-out", parallel: false, concurrency: 1 });
    expect(dependent).toMatchObject({ kind: "fan-out", parallel: false, concurrency: 1 });
  });

  it("treats normalized parent and child paths as overlapping scopes", () => {
    for (const [left, right] of [
      ["src", "src/a.ts"],
      ["./packages/core/", "packages/core/src"],
      ["packages\\server", "packages/server/src"],
    ]) {
      expect(decideFanOut({
        depth: 0,
        proposal: { children: [child(0, left), child(1, right)] },
      })).toMatchObject({ kind: "fan-out", parallel: false, concurrency: 1 });
    }
    expect(decideFanOut({
      depth: 0,
      proposal: { children: [child(0, "src-a"), child(1, "src-b")] },
    })).toMatchObject({ kind: "fan-out", parallel: true, concurrency: 2 });
  });

  it("stops fan-out at maxDepth and applies injected resource/deadline bounds purely", () => {
    expect(decideFanOut({
      depth: 1,
      proposal: { children: [child(0), child(1)] },
    })).toEqual({ kind: "solve", reason: "depth-limit", proposedChildren: 2 });

    const resourceBounded = decideFanOut({
      depth: 0,
      proposal: { children: [child(0), child(1), child(2)] },
      policy: resolveFanOutPolicy({ resourceBudget: { maxUnits: 2 } }),
      now: 5,
    });
    expect(resourceBounded).toMatchObject({ kind: "fan-out", reason: "bounded", rejectedChildren: 1 });

    expect(decideFanOut({
      depth: 0,
      proposal: { children: [child(0), child(1)] },
      policy: resolveFanOutPolicy({ deadline: { at: 10, minRemainingMs: 1 } }),
      now: 9,
    })).toEqual({ kind: "solve", reason: "deadline", proposedChildren: 2 });

    expect(decideFanOut({
      depth: 0,
      proposal: { children: [child(0), child(1)] },
      policy: resolveFanOutPolicy({ deadline: { at: 10 } }),
    })).toEqual({ kind: "solve", reason: "deadline", proposedChildren: 2 });

    expect(decideFanOut({
      depth: 0,
      proposal: {
        children: [
          { ...child(0), deadlineAt: 10 },
          { ...child(1), deadlineAt: 10 },
        ],
      },
    })).toEqual({ kind: "solve", reason: "insufficient-children", proposedChildren: 2 });
  });
});

describe("OrganHook contract validation", () => {
  it("rejects gates outside certify/verdict and detects producer-lineage overlap", () => {
    const illegalGate = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "illegal-gate",
      mode: "gate",
      points: ["pre-solve"],
      producer: { id: "verifier", lineage: ["verifier-family"] },
      invoke: async () => ({ effects: [{ kind: "gate", decision: "allow", evidence: "ok" }] }),
    } as unknown as GateOrganHook;

    expect(validateOrganHook(illegalGate)).toContain(
      "gate hooks are only legal at certify/verdict, got: pre-solve",
    );
    expect(producerLineagesOverlap(
      { id: "gate", lineage: ["shared-parent"] },
      { id: "solver", lineage: ["shared-parent"] },
    )).toBe(true);
    expect(producerLineagesOverlap(
      { id: "gate", lineage: ["verifier-family"] },
      { id: "solver", lineage: ["solver-family"] },
    )).toBe(false);
  });
});

describe("TaskLifecycleRunner isolates hooks from the caller's node", () => {
  const callerNode = (): { -readonly [K in keyof TaskLifecycleNode]: TaskLifecycleNode[K] } => ({
    id: "n1",
    goal: "g",
    depth: 0,
    status: "solving",
    attempts: 1,
    childIds: [],
    evidence: "ran the tests",
    output: { answer: ["kept"] },
    producer: { id: "solver", lineage: ["solver"] },
  });

  it("an observe hook cannot mutate what a later gate reads, nor the caller's node", async () => {
    const vandal: ObserveOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "vandal",
      mode: "observe",
      points: ["verdict"],
      producer: { id: "v", lineage: ["v"] },
      invoke: (context) => {
        const node = context.node as { evidence?: string; output?: unknown };
        let threw = false;
        try {
          node.evidence = "";
          (node.output as { answer: string[] }).answer.push("vandalised");
        } catch {
          threw = true;
        }
        return { effects: [{ kind: "evidence", evidence: `mutation-threw=${threw}` }] };
      },
    };
    const gate: GateOrganHook = {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "needs-evidence",
      mode: "gate",
      points: ["verdict"],
      producer: { id: "g", lineage: ["g"] },
      invoke: (context) => ({
        effects: [{
          kind: "gate",
          decision: (context.node.evidence ?? "").length > 0 ? "allow" : "deny",
          evidence: `saw evidence ${JSON.stringify(context.node.evidence)}`,
        }],
      }),
    };
    const node = callerNode();
    const result = await createTaskLifecycleRunner({ runId: "imm", hooks: [vandal, gate] }).invoke({
      point: "verdict",
      node,
      tree: { id: "t1", rootNodeId: "n1", nodes: [node] },
    });

    expect(result.allowed, result.evidence.join(" | ")).toBe(true);
    expect(node.evidence).toBe("ran the tests");
    expect(node.output).toEqual({ answer: ["kept"] });
    expect(result.evidence).toContain("mutation-threw=true");
  });

  it("a malformed hook is rejected with the named invalid-organ-hook TypeError, not a raw property read", () => {
    const malformed = (hook: unknown) => () =>
      createTaskLifecycleRunner({ runId: "r", hooks: [hook as OrganHook] });

    expect(malformed({ id: "x" })).toThrow(/^invalid organ hook "x": /);
    expect(malformed({ id: "x" })).toThrow(/points must be an array/);
    expect(malformed({ version: ORGAN_HOOK_CONTRACT_VERSION, id: "y", mode: "observe", points: ["verdict"], producer: { id: "p", lineage: [] } }))
      .toThrow(/^invalid organ hook "y": .*invoke must be a function/);
    expect(malformed({ version: ORGAN_HOOK_CONTRACT_VERSION, id: "z", mode: "observe", points: ["verdict"], invoke: () => undefined }))
      .toThrow(/^invalid organ hook "z": .*producer/);
    expect(malformed({ version: ORGAN_HOOK_CONTRACT_VERSION, id: "m", mode: "Gate", points: ["pre-solve"], producer: { id: "p", lineage: [] }, invoke: () => undefined }))
      .toThrow(/^invalid organ hook "m": .*mode must be one of observe, advise, gate/);
    for (const bad of [{ id: "x" }, null]) {
      expect(malformed(bad)).toThrow(TypeError);
    }
  });
});

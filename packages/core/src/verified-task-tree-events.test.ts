// TreeEvent's node fields (parentId, depth, status, verdict, attempt): present on a run with an explicit identity,
// absent on the plain call, and enough to fold the tree from the events alone. The solver and certifier are
// scripted (deterministic): the certifier fails a leaf's first attempt once and passes its second.
import { describe, expect, it } from "vitest";
import { runVerifiedTaskTree, type CertifyResult, type TreeEvent, type VerifiedTaskTreeOptions } from "./verified-task-tree.js";

function scripted(): VerifiedTaskTreeOptions {
  return {
    solve: async (node) => ({ output: `${node.goal} (attempt ${node.attempts})` }),
    certify: async (node): Promise<CertifyResult> => {
      if (node.goal === "root") return node.childIds.length > 0
        ? { verdict: "pass", evidence: "children add up", certificateKind: "formal" }
        : { verdict: "insufficient", evidence: "too big to check as one step", certificateKind: "none" };
      if (node.goal === "flaky" && node.attempts === 1) return { verdict: "fail", evidence: "first draft misses a case", certificateKind: "formal" };
      return { verdict: "pass", evidence: `${node.goal} checks out`, certificateKind: "formal" };
    },
    decompose: async (node) => ({ subgoals: node.goal === "root" ? [{ goal: "steady" }, { goal: "flaky" }] : [] }),
    concurrency: 1,
    maxDepth: 2,
  };
}

interface Folded { readonly id: string; parentId: string | null; status: string | undefined; verdict: string | null; attempts: number | undefined }

/** The tree as the events alone describe it: each node as its last event left it, its verdict from its last certificate. */
function fold(events: readonly TreeEvent[]): Folded[] {
  const nodes = new Map<string, Folded>();
  for (const event of events) {
    const node = nodes.get(event.nodeId) ?? { id: event.nodeId, parentId: event.parentId ?? null, status: undefined, verdict: null, attempts: undefined };
    node.status = event.status;
    node.attempts = event.attempt;
    if (event.verdict !== undefined) node.verdict = event.verdict;
    nodes.set(event.nodeId, node);
  }
  return [...nodes.values()];
}

describe("TreeEvent node fields (scripted solver and certifier, deterministic)", () => {
  it("are absent on the plain call, so its event bytes stay as they were", async () => {
    const events: TreeEvent[] = [];
    await runVerifiedTaskTree("root", { ...scripted(), onEvent: (event) => events.push(event) });
    for (const event of events) expect(Object.keys(event).sort()).toEqual(["detail", "goal", "kind", "nodeId"].filter((key) => key in event).sort());
    expect(events.some((event) => "status" in event || "verdict" in event || "depth" in event)).toBe(false);
  });

  it("describe each node on a run with an explicit identity, and fold to TreeResult.nodes", async () => {
    const events: TreeEvent[] = [];
    const result = await runVerifiedTaskTree("root", { ...scripted(), runId: "events-test", onEvent: (event) => events.push(event) });
    expect(result.verified).toBe(true);
    for (const event of events) {
      const node = result.nodes.find((item) => item.id === event.nodeId)!;
      expect(event.depth).toBe(node.depth);
      expect(event.parentId).toBe(node.parentId);
      expect(typeof event.status).toBe("string");
      expect(typeof event.attempt).toBe("number");
    }
    const verdicts = events.filter((event) => event.verdict !== undefined).map((event) => [event.kind, event.goal, event.verdict, event.attempt]);
    expect(verdicts).toEqual([
      ["certify", "root", "insufficient", 1],
      ["certify", "steady", "pass", 1],
      ["certify", "flaky", "fail", 1],
      ["certify", "flaky", "pass", 2],
      ["compose_certify", "root", "pass", 1]
    ]);
    const lastVerdict = new Map(events.filter((event) => event.verdict !== undefined).map((event) => [event.nodeId, event.verdict]));
    expect(fold(events)).toEqual(result.nodes.map((node) => ({
      id: node.id, parentId: node.parentId ?? null, status: node.status, verdict: lastVerdict.get(node.id) ?? null, attempts: node.attempts
    })));
    expect(result.nodes.map((node) => [node.goal, node.status, node.attempts]))
      .toEqual([["root", "verified", 1], ["steady", "verified", 1], ["flaky", "verified", 2]]);
  });
});

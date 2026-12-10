import { describe, expect, it } from "vitest";
import { runVerifiedTaskTree, type CertifyResult, type TaskNode, type VerifiedTaskTreeOptions } from "./verified-task-tree.js";

/** Verified task tree: the gate is fail-closed under every dependency failure, bounded, and root-verified means all-verified. */
const pass: CertifyResult = { verdict: "pass", evidence: "ok", certificateKind: "formal" };
const fail: CertifyResult = { verdict: "fail", evidence: "no", certificateKind: "formal" };
const base = (over: Partial<VerifiedTaskTreeOptions> = {}): VerifiedTaskTreeOptions => ({
  solve: async () => ({ output: 1 }),
  certify: async () => pass,
  decompose: async () => ({ subgoals: [] }),
  ...over
});
let seed = 99;
const rnd = (): number => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

describe("dependency failures never produce a verified tree", () => {
  it("a solver, certifier or decomposer that throws rejects the run (it is never swallowed into verified)", async () => {
    await expect(runVerifiedTaskTree("g", base({ solve: async () => { throw new Error("solver down"); } }))).rejects.toThrow("solver down");
    await expect(runVerifiedTaskTree("g", base({ certify: async () => { throw new Error("cert down"); } }))).rejects.toThrow("cert down");
    await expect(runVerifiedTaskTree("g", base({ certify: async () => fail, decompose: async () => { throw new Error("dec down"); } }))).rejects.toThrow("dec down");
  });

  it("a certifier that returns nothing, or a verdict that is not pass/fail/insufficient, never verifies", async () => {
    await expect(runVerifiedTaskTree("g", base({ certify: (async () => undefined) as never }))).rejects.toThrow();
    for (const verdict of ["maybe", "PASS", "", "passed", null, 1]) {
      const r = await runVerifiedTaskTree("g", base({ certify: (async () => ({ verdict, evidence: "e", certificateKind: "formal" })) as never }));
      expect(r.verified, String(verdict)).toBe(false);
      expect(r.root.status, String(verdict)).toBe("abandoned");
    }
  });

  it("a fail with no way to decompose abandons the root with its evidence; an insufficient leaf is not accepted", async () => {
    for (const cert of [fail, { ...fail, verdict: "insufficient" as const }]) {
      const r = await runVerifiedTaskTree("g", base({ certify: async () => cert }));
      expect(r.verified).toBe(false);
      expect(r.root.status).toBe("abandoned");
      expect(r.root.evidence).toContain("no");
    }
  });
});

describe("bounds", () => {
  it("an endless decomposition stops at maxDepth and every solve is bounded by attempts x nodes", async () => {
    let solves = 0;
    const r = await runVerifiedTaskTree("g", base({
      maxDepth: 3, maxAttemptsPerNode: 2, deadRouteThreshold: 2,
      solve: async () => { solves += 1; return { output: 1 }; },
      certify: async () => fail,
      decompose: async () => ({ subgoals: [{ goal: "a" }, { goal: "b" }] })
    }));
    expect(r.verified).toBe(false);
    expect(Math.max(...r.nodes.map((n) => n.depth))).toBe(3);
    expect(solves).toBeLessThanOrEqual(r.nodes.length * 2);
  });

  it("maxAttemptsPerNode and deadRouteThreshold below 1 count as 1: exactly one solve per leaf", async () => {
    let solves = 0;
    await runVerifiedTaskTree("g", base({ maxAttemptsPerNode: 0, deadRouteThreshold: -4, solve: async () => { solves += 1; return { output: 1 }; }, certify: async () => fail }));
    expect(solves).toBe(1);
  });

  it("sibling concurrency never exceeds the option, and 1 serialises", async () => {
    for (const limit of [1, 2, 3]) {
      let live = 0; let peak = 0;
      const r = await runVerifiedTaskTree("g", base({
        concurrency: limit,
        decompose: async () => ({ subgoals: Array.from({ length: 7 }, (_, i) => ({ goal: `leaf-${i}` })) }),
        certify: async (n) => (n.goal === "g" && n.childIds.length === 0 ? fail : pass),
        solve: async () => { live += 1; peak = Math.max(peak, live); await new Promise((x) => setTimeout(x, 5)); live -= 1; return { output: 1 }; }
      }));
      expect(r.verified, `limit ${limit}`).toBe(true);
      expect(peak, `limit ${limit}`).toBeLessThanOrEqual(limit);
      if (limit > 1) expect(peak).toBeGreaterThan(1);
    }
  });

  it("an empty or whitespace subgoal never becomes a verified node by itself", async () => {
    const r = await runVerifiedTaskTree("g", base({ certify: async (n) => (n.parentId === undefined ? fail : fail), decompose: async () => ({ subgoals: [{ goal: "" }, { goal: "   " }] }) }));
    expect(r.verified).toBe(false);
  });
});

describe("invariants over random certificate behaviour", () => {
  it("root verified implies every live node verified and every verified node passed a certificate; a composition the certifier rejects is never verified", async () => {
    for (let trial = 0; trial < 120; trial += 1) {
      const passedOn = new Set<string>();
      const failRate = rnd();
      const composeFails = rnd() < 0.3;
      const r = await runVerifiedTaskTree(`root-${trial}`, base({
        maxDepth: 3, maxAttemptsPerNode: 2,
        solve: async (n) => ({ output: n.goal }),
        certify: async (n) => {
          const isComposition = n.childIds.length > 0;
          if (isComposition && composeFails) return fail;
          const ok = rnd() >= failRate;
          if (ok) passedOn.add(n.id);
          return ok ? pass : fail;
        },
        decompose: async () => ({ subgoals: rnd() < 0.5 ? [] : [{ goal: "x" }, { goal: "y" }] })
      }));
      const live = r.nodes.filter((n: TaskNode) => n.status !== "pruned");
      if (r.verified) {
        expect(live.every((n) => n.status === "verified"), `trial ${trial}: verified root with a non-verified node`).toBe(true);
        for (const n of live) expect(passedOn.has(n.id), `trial ${trial}: node ${n.id} verified without a passing certificate`).toBe(true);
      } else {
        expect(r.root.status === "verified", `trial ${trial}: unverified result with a verified root`).toBe(false);
      }
      if (composeFails && r.root.childIds.length > 0) expect(r.verified, `trial ${trial}`).toBe(false);
    }
  });

  it("the events of a run are well-formed: every id exists, a verified event follows a pass certify, and ids are unique", async () => {
    const events: Array<{ kind: string; nodeId: string; detail?: string }> = [];
    const r = await runVerifiedTaskTree("g", base({ onEvent: (e) => events.push(e), certify: async (n) => (n.childIds.length === 0 && n.goal === "g" ? fail : pass), decompose: async () => ({ subgoals: [{ goal: "a" }, { goal: "b" }] }) }));
    const ids = r.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of events) expect(ids).toContain(e.nodeId);
    for (const v of events.filter((e) => e.kind === "verified")) {
      const earlier = events.slice(0, events.indexOf(v)).filter((e) => e.nodeId === v.nodeId && (e.kind === "certify" || e.kind === "compose_certify"));
      expect(earlier.some((e) => /verdict=pass/.test(e.detail ?? "")), `node ${v.nodeId}`).toBe(true);
    }
  });

  it("an observer that throws does not change the outcome", async () => {
    const r = await runVerifiedTaskTree("g", base({ onEvent: () => { throw new Error("log sink down"); } }));
    expect(r.verified).toBe(true);
  });
});

describe("composition guards, each isolated", () => {
  const byGoal = (rootCerts: CertifyResult[]) => {
    let rootCalls = 0;
    return async (node: TaskNode): Promise<CertifyResult> => node.depth === 0 ? (rootCerts[rootCalls++] ?? rootCerts[rootCerts.length - 1]!) : pass;
  };
  it("a composition certificate that is 'insufficient' (or fail) leaves the root unverified, though every child verified", async () => {
    for (const verdict of ["insufficient", "fail"] as const) {
      const r = await runVerifiedTaskTree("g", base({
        certify: byGoal([fail, { verdict, evidence: "does not add up", certificateKind: "formal" }]),
        decompose: async () => ({ subgoals: [{ goal: "a" }, { goal: "b" }] })
      }));
      expect(r.verified, verdict).toBe(false);
      expect(r.root.status, verdict).toBe("abandoned");
      expect(r.nodes.filter((n) => n.depth === 1).map((n) => n.status), verdict).toEqual(["verified", "verified"]);
    }
  });

  it("one failed child abandons the parent BEFORE composition is even tried, while its sibling stays verified", async () => {
    const events: string[] = [];
    const r = await runVerifiedTaskTree("g", base({
      certify: async (node) => node.depth === 0 || node.goal === "a" ? (node.depth === 0 ? fail : pass) : fail,
      decompose: async (node) => node.depth === 0 ? { subgoals: [{ goal: "a" }, { goal: "b" }] } : { subgoals: [] },
      onEvent: (e: { kind: string }) => { events.push(e.kind); }
    } as never));
    expect(r.verified).toBe(false);
    const kids = r.nodes.filter((n) => n.depth === 1);
    expect(kids.find((n) => n.goal === "a")!.status).toBe("verified");
    expect(kids.find((n) => n.goal === "b")!.status).toBe("abandoned");
    expect(r.root.status).toBe("abandoned");
    expect(events).not.toContain("compose_certify");
  });
});

import { describe, expect, it } from "vitest";
import {
  evaluatePromotion,
  rollback,
  makeHeldOutReplayer,
  OMEGA_AGENT_VERSION_PROMOTION_PROTOCOL,
  type HeldOutSlice,
  type PromotionDeps,
  type SpecReplayer
} from "./agent-version-promotion.js";
import { deployAgent, type DeployedAgent } from "./deployed-agent.js";
import { deployedAgentToSpec, type CandidateVersion } from "./agent-improvement-cycle.js";
import { proposeAgentSpecModification } from "./agent-self-modification.js";
import { createLineageDag, type LineageDag } from "./lineage-dag.js";
import {
  type BayesianSampler,
  OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL
} from "./index.js";
import type { HeldOutEvalSummary, HeldOutEvalResult } from "./held-out-eval.js";
import type { AgentSpec } from "./types.js";

// ---------------------------------------------------------------------------
// Deterministic, seeded sampler (mirrors bayesian-population-improvement.test.ts)
// ---------------------------------------------------------------------------

class SeededSampler implements BayesianSampler {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  uniform(): number {
    this.state = (Math.imul(this.state, 1_664_525) + 1_013_904_223) >>> 0;
    return (this.state + 1) / 4_294_967_297;
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AT = "2026-06-22T00:00:00.000Z";

/** A deployed agent + a lineage DAG seeded with the genesis (active) node — the version store the gate threads. */
function deployWithGenesis(): { agent: DeployedAgent; lineage: LineageDag } {
  const agent = deployAgent({
    agentId: "support-bot",
    tenantScope: "tenant-a",
    spec: "Answer support questions.",
    successSignal: { kind: "accept-callback" },
    createdAt: AT
  });
  const lineage = createLineageDag();
  lineage.add({
    id: agent.activeVersion, // "v0"
    parents: [],
    fitness: 0,
    summary: "genesis",
    meta: { agentId: agent.agentId, spec: specToPlain(deployedAgentToSpec(agent)) }
  });
  return { agent, lineage };
}

function specToPlain(spec: AgentSpec): Record<string, unknown> {
  return JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
}

/**
 * A real {@link CandidateVersion}: a genuine `proposeAgentSpecModification` proposal (append an instruction guard)
 * whose `baselineSpecFingerprint` matches the active spec — so the gate's materialiser does not fail-closed.
 */
function realCandidate(agent: DeployedAgent): CandidateVersion {
  const spec = proposeAgentSpecModification(
    deployedAgentToSpec(agent),
    { errorClasses: { hallucination: 3 } },
    { errorClassThreshold: 2, instructionGuards: { hallucination: "Cite a source for every claim." } },
    { proposedAt: AT }
  );
  expect(spec.changes.length).toBe(1); // a real change exists, else the test would be vacuous.
  return {
    protocol: OMEGA_AGENT_IMPROVEMENT_CYCLE_PROTOCOL,
    baseVersion: agent.activeVersion,
    spec,
    memoryDelta: {
      // minimal ReconciliationResult — unused by the gate (carried for lineage/provenance only).
      proposals: [],
      summary: { totalProposals: 0, byKind: {} }
    } as unknown as CandidateVersion["memoryDelta"],
    derivedFromExperienceIds: ["e1", "e2", "e3"]
  };
}

/** Build a held-out slice; `pastPassing` ids are the anti-forgetting set. */
function slice(taskIds: readonly string[], pastPassing: readonly string[]): HeldOutSlice {
  return {
    tasks: taskIds.map((id) => ({
      id,
      question: `q-${id}`,
      reference: `gold-${id}`,
      capability: "support",
      pastPassing: pastPassing.includes(id)
    }))
  };
}

/**
 * A deterministic {@link SpecReplayer}: returns the per-task pass verdict from a fixed map keyed by spec identity.
 * The active spec is identified by having NO instruction guard; the candidate by carrying it. This lets one
 * replayer answer differently for active vs candidate WITHOUT a model.
 */
function fixedReplayer(
  activePass: Readonly<Record<string, boolean>>,
  candidatePass: Readonly<Record<string, boolean>>
): SpecReplayer {
  return (spec, sl) => {
    const isCandidate = spec.instructions.includes("Cite a source");
    const verdicts = isCandidate ? candidatePass : activePass;
    return summary(sl, verdicts);
  };
}

function summary(sl: HeldOutSlice, verdicts: Readonly<Record<string, boolean>>): HeldOutEvalSummary {
  const results: HeldOutEvalResult[] = sl.tasks.map((t) => ({
    id: t.id,
    proven: verdicts[t.id] ?? false,
    answer: "",
    evidence: ""
  }));
  const passed = results.filter((r) => r.proven).length;
  return {
    total: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    byLevel: {},
    calibration: { meanConfidencePass: null, meanConfidenceFail: null, n: 0 },
    results
  };
}

function baseDeps(lineage: LineageDag, replay: SpecReplayer): PromotionDeps {
  return {
    replay,
    sampler: new SeededSampler(42),
    lineage,
    posteriorDraws: 4096,
    at: AT
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("agent-version-promotion — the governed promotion gate", () => {
  it("HAPPY: a robustly-better candidate is promoted and a lineage node with the spec snapshot is written", async () => {
    const { agent, lineage } = deployWithGenesis();
    const candidate = realCandidate(agent);
    const ids = ["t1", "t2", "t3", "t4", "t5"];
    // candidate 5/5, active 1/5 → Beta(6,1) vs Beta(2,5), P(cand>active) ≈ 0.99 (clears 0.95).
    const active = Object.fromEntries(ids.map((id, i) => [id, i === 0]));
    const cand = Object.fromEntries(ids.map((id) => [id, true]));
    const deps = baseDeps(lineage, fixedReplayer(active, cand));

    const before = lineage.nodes().length;
    const result = await evaluatePromotion({ agent, candidate, heldOut: slice(ids, ids.slice(0, 1)), deps });

    expect(result.decision).toBe("promote");
    expect(result.evidence.protocol).toBe(OMEGA_AGENT_VERSION_PROMOTION_PROTOCOL);
    expect(result.evidence.stage).toBe("promoted");
    expect(result.lineageNode).toBeDefined();
    // a node was actually written, and it is the candidate's new active version, descending from v0.
    expect(lineage.nodes().length).toBe(before + 1);
    const node = lineage.get(result.lineageNode!.id);
    expect(node).toBeDefined();
    expect(node!.parents).toEqual([agent.activeVersion]);
    // the new spec snapshot is in meta — and it carries the appended instruction (lossless).
    const snapSpec = node!.meta!["spec"] as unknown as AgentSpec;
    expect(snapSpec.instructions).toContain("Cite a source for every claim.");
    // robust evidence cleared the bar.
    expect(result.evidence.robust.cleared).toBe(true);
    expect(result.evidence.robust.probCandidateBetter).toBeGreaterThanOrEqual(0.95);
  });

  it("FAILURE-PATH (load-bearing): a candidate that REGRESSES a past-passing task is REJECTED and activeVersion is unchanged", async () => {
    const { agent, lineage } = deployWithGenesis();
    const candidate = realCandidate(agent);
    const ids = ["t1", "t2", "t3", "t4", "t5"];
    // Held-out + robust would PASS on aggregate (candidate 4/5 vs active 1/5), BUT t1 is past-passing and the
    // candidate FAILS it → anti-forgetting must reject. If the anti-forgetting check were removed, this promotes.
    const active = { t1: true, t2: false, t3: false, t4: false, t5: false };
    const cand = { t1: false, t2: true, t3: true, t4: true, t5: true };
    const deps = baseDeps(lineage, fixedReplayer(active, cand));

    const before = lineage.nodes().length;
    const result = await evaluatePromotion({
      agent,
      candidate,
      heldOut: slice(ids, ["t1"]), // t1 is the protected competency the candidate breaks
      deps
    });

    expect(result.decision).toBe("reject");
    expect(result.evidence.stage).toBe("anti-forgetting");
    expect(result.evidence.antiForgetting.decision).toBe("reject");
    expect(result.evidence.antiForgetting.regressedCapabilities).toContain("support");
    expect(result.lineageNode).toBeUndefined();
    // NO write: the version store is unchanged and activeVersion still points at genesis.
    expect(lineage.nodes().length).toBe(before);
    expect(agent.activeVersion).toBe("v0");
    expect(lineage.get("support-bot@v1")).toBeUndefined();
  });

  it("ROBUST: a lucky small-sample win below P>=0.95 is NOT promoted (no regression, held-out higher)", async () => {
    const { agent, lineage } = deployWithGenesis();
    const candidate = realCandidate(agent);
    const ids = ["t1", "t2"];
    // candidate 2/2 vs active 1/2 → Beta(3,1) vs Beta(2,2): the candidate IS ahead on the slice, no past task
    // regresses, yet P(cand>active) ≈ 0.69 < 0.95 → must be rejected for lack of robustness, not for forgetting.
    const active = { t1: true, t2: false };
    const cand = { t1: true, t2: true };
    const deps = baseDeps(lineage, fixedReplayer(active, cand));

    const before = lineage.nodes().length;
    const result = await evaluatePromotion({
      agent,
      candidate,
      heldOut: slice(ids, ["t1"]), // t1 is past-passing AND the candidate retains it (so anti-forgetting passes)
      deps
    });

    expect(result.decision).toBe("reject");
    expect(result.evidence.stage).toBe("robust");
    expect(result.evidence.antiForgetting.decision).toBe("promote"); // forgetting was NOT the reason
    expect(result.evidence.robust.cleared).toBe(false);
    expect(result.evidence.robust.probCandidateBetter).toBeLessThan(0.95);
    expect(result.lineageNode).toBeUndefined();
    expect(lineage.nodes().length).toBe(before);
  });

  it("ROLLBACK: restores a prior version's exact spec snapshot losslessly", async () => {
    const { agent, lineage } = deployWithGenesis();
    const ids = ["t1", "t2", "t3", "t4", "t5"];
    const active = Object.fromEntries(ids.map((id, i) => [id, i === 0]));
    const cand = Object.fromEntries(ids.map((id) => [id, true]));

    // Promote once: v0 → v1.
    const c1 = realCandidate(agent);
    const r1 = await evaluatePromotion({
      agent,
      candidate: c1,
      heldOut: slice(ids, ids.slice(0, 1)),
      deps: baseDeps(lineage, fixedReplayer(active, cand))
    });
    expect(r1.decision).toBe("promote");
    const v1 = r1.lineageNode!.id;
    const v1Spec = r1.lineageNode!.meta!["spec"] as unknown as AgentSpec;
    expect(v1Spec.instructions).toContain("Cite a source for every claim.");

    // The deployment is now serving v1.
    const agentAtV1: DeployedAgent = { ...agent, activeVersion: v1, spec: v1Spec.instructions };

    // Roll back to genesis (v0) and confirm the original spec is restored exactly.
    const back = rollback(agentAtV1, "v0", lineage);
    expect(back.agent.activeVersion).toBe("v0");
    expect(back.restoredSpec.instructions).toBe("Answer support questions.");
    expect(back.restoredSpec.instructions).not.toContain("Cite a source");
    expect(back.agent.spec).toBe("Answer support questions.");
    // every other field is untouched.
    expect(back.agent.agentId).toBe(agent.agentId);
    expect(back.agent.tenantScope).toBe(agent.tenantScope);

    // Rolling back to an UNKNOWN version is fail-closed (loud), never a silent no-op.
    expect(() => rollback(agentAtV1, "does-not-exist", lineage)).toThrow(/not a node in the lineage DAG/);
  });

  it("FAIL-CLOSED: a gate that THROWS yields reject with zero writes (no lineage node, activeVersion unchanged)", async () => {
    const { agent, lineage } = deployWithGenesis();
    const candidate = realCandidate(agent);
    const ids = ["t1", "t2", "t3"];
    const throwingReplayer: SpecReplayer = () => {
      throw new Error("replayer exploded");
    };
    const deps = baseDeps(lineage, throwingReplayer);

    const before = lineage.nodes().length;
    const result = await evaluatePromotion({ agent, candidate, heldOut: slice(ids, ["t1"]), deps });

    expect(result.decision).toBe("reject");
    expect(result.evidence.error).toContain("replayer exploded");
    expect(result.evidence.reasons.some((r) => r.includes("fail-closed"))).toBe(true);
    expect(result.lineageNode).toBeUndefined();
    expect(lineage.nodes().length).toBe(before); // nothing was written
  });

  it("composes the REAL held-out loop: makeHeldOutReplayer runs runHeldOutEval (gold withheld) and grades", async () => {
    const { agent } = deployWithGenesis();
    // The candidate spec answers correctly; the active spec answers wrong → the replayer must score them apart
    // using the framework's producer-independent held-out grading (not a stub).
    const replay = makeHeldOutReplayer((spec) => {
      const correct = spec.instructions.includes("Cite a source");
      return (_question, view) => ({ answer: correct ? `gold-${view.id}` : "wrong" });
    });
    const sl = slice(["t1", "t2"], []);
    const candidate = realCandidate(agent);
    const candSpec = deployedAgentToSpec({ ...agent, spec: "Answer support questions. Cite a source for every claim." });

    const candSummary = await replay(candSpec, sl);
    const activeSummary = await replay(deployedAgentToSpec(agent), sl);
    expect(candSummary.passed).toBe(2); // graded PASS against the held-out gold it never saw directly
    expect(activeSummary.passed).toBe(0);
    expect(candidate.spec.changes.length).toBe(1);
  });
});

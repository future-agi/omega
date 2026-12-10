/**
 * (deep) living-agent promotion rules and failure paths, driven through the real runDeployedAgentCycle.
 *
 * Proves the deployment runtime COMPOSES the REAL Phase 2 (runImprovementCycle) + REAL Phase 3 (evaluatePromotion)
 * + the exactly-once lease — driven only by injected deps (no stubbed phases). Order: failure/fallback FIRST.
 * The candidate is built by Phase 2 from a graded experience whose weakness yields the SAME spec change the gate's
 * replayer keys on ("Cite a source…"), so active vs candidate are distinguished without a model.
 */

import { describe, expect, it } from "vitest";
import { rollback } from "./agent-version-promotion.js";
import { runDeployedAgentCycle, type CycleLease } from "./living-agent-runtime.js";
import { AgentExperienceStore, deployAgent, type DeployedAgent } from "./deployed-agent.js";
import { deployedAgentToSpec, type ImprovementCycleDeps } from "./agent-improvement-cycle.js";
import { createLineageDag, type LineageDag } from "./lineage-dag.js";
import type { HeldOutSlice, PromotionDeps, SpecReplayer } from "./agent-version-promotion.js";
import type { BayesianSampler } from "./bayesian-population-improvement.js";
import type { HeldOutEvalResult, HeldOutEvalSummary } from "./held-out-eval.js";
import type { AgentSpec } from "./types.js";

const AT = "2026-06-22T00:00:00.000Z";
const IDS = ["t1", "t2", "t3", "t4", "t5"] as const;

class SeededSampler implements BayesianSampler {
  private state: number;
  constructor(seed: number) { this.state = seed >>> 0; }
  uniform(): number {
    this.state = (Math.imul(this.state, 1_664_525) + 1_013_904_223) >>> 0;
    return (this.state + 1) / 4_294_967_297;
  }
}

function specToPlain(spec: AgentSpec): Record<string, unknown> {
  return JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
}

/** Agent + lineage seeded with the genesis (active) node — the version store the gate threads. */
function deployWithGenesis(): { agent: DeployedAgent; lineage: LineageDag } {
  const agent = deployAgent({ agentId: "support-bot", tenantScope: "tenant-a", spec: "Answer support questions.", successSignal: { kind: "accept-callback" }, createdAt: AT });
  const lineage = createLineageDag();
  lineage.add({ id: agent.activeVersion, parents: [], fitness: 0, summary: "genesis", meta: { agentId: agent.agentId, spec: specToPlain(deployedAgentToSpec(agent)) } });
  return { agent, lineage };
}

/** A store with one execution-graded experience whose weakness (hallucination) yields the guard the replayer keys on. */
function storeWithWeakness(agent: DeployedAgent): AgentExperienceStore {
  const store = new AgentExperienceStore();
  store.append({ agentId: agent.agentId, tenantScope: agent.tenantScope, version: agent.activeVersion, input: "q", outcome: "failure", executedScore: 0, at: AT, metadata: { weakness: { errorClasses: { hallucination: 3 } } } });
  return store;
}

const improvementDeps: ImprovementCycleDeps = {
  dueDecider: () => ({ due: true }),
  criteria: { errorClassThreshold: 2, instructionGuards: { hallucination: "Cite a source for every claim." } },
  proposedAt: AT,
  consolidateOptions: { now: AT, idFactory: (prefix: string, index: number) => `${prefix}_${index}` }
};

function slice(pastPassing: readonly string[]): HeldOutSlice {
  return { tasks: IDS.map((id) => ({ id, question: `q-${id}`, reference: `gold-${id}`, capability: "support", pastPassing: pastPassing.includes(id) })) };
}

function summary(sl: HeldOutSlice, verdicts: Readonly<Record<string, boolean>>): HeldOutEvalSummary {
  const results: HeldOutEvalResult[] = sl.tasks.map((t) => ({ id: t.id, proven: verdicts[t.id] ?? false, answer: "", evidence: "" }));
  const passed = results.filter((r) => r.proven).length;
  return { total: results.length, passed, passRate: results.length === 0 ? 0 : passed / results.length, byLevel: {}, calibration: { meanConfidencePass: null, meanConfidenceFail: null, n: 0 }, results };
}

/** Distinguishes candidate from active GENERICALLY: the Phase-2 candidate's materialised spec carries the guard. */
function replayer(activePass: Record<string, boolean>, candidatePass: Record<string, boolean>): SpecReplayer {
  return (spec, sl) => summary(sl, spec.instructions.includes("Cite a source") ? candidatePass : activePass);
}

function promotionDeps(lineage: LineageDag, replay: SpecReplayer): PromotionDeps {
  return { replay, sampler: new SeededSampler(42), lineage, posteriorDraws: 4096, at: AT };
}

/** Exactly-once lease: first acquire wins, every later acquire of the same key loses. */
function onceLease(): CycleLease {
  let used = false;
  return { acquire: () => { if (used) return false; used = true; return true; } };
}


describe("living agents: promotion rules and failure paths (deep)", () => {
  const allPass = { t1: true, t2: true, t3: true, t4: true, t5: true };
  const run = (agent: DeployedAgent, lineage: LineageDag, replay: SpecReplayer, extra: Partial<Parameters<typeof runDeployedAgentCycle>[0]> = {}) =>
    runDeployedAgentCycle({ agent, store: storeWithWeakness(agent), heldOut: slice(["t1"]), cycleKey: "k", improvementDeps, promotionDeps: promotionDeps(lineage, replay), ...extra });

  it("a candidate that is merely EQUAL to the active version is not promoted (no churn)", async () => {
    const { agent, lineage } = deployWithGenesis();
    const r = await run(agent, lineage, replayer(allPass, allPass));
    expect(r.outcome).toBe("rejected");
    expect(r.agent.activeVersion).toBe("v0");
  });

  it("a WORSE candidate is rejected even with no past-passing task regressed", async () => {
    const { agent, lineage } = deployWithGenesis();
    const r = await run(agent, lineage, replayer(allPass, { t1: false, t2: false, t3: true, t4: true, t5: true }));
    expect(r.outcome).toBe("rejected");
  });

  it("a candidate that is better overall but regresses a past-passing task is rejected at the anti-forgetting stage", async () => {
    const { agent, lineage } = deployWithGenesis();
    const before = lineage.nodes().length;
    const r = await run(agent, lineage, replayer({ t1: true }, { t1: false, t2: true, t3: true, t4: true, t5: true }));
    expect(r.outcome).toBe("rejected");
    expect(r.promotion?.evidence.stage).toBe("anti-forgetting");
    expect(lineage.nodes().length).toBe(before);
    expect(r.agent.activeVersion).toBe("v0");
  });

  it("a candidate summary with NO result for a past-passing task fails closed at anti-forgetting and writes no node", async () => {
    const { agent, lineage } = deployWithGenesis();
    const before = lineage.nodes().length;
    const replay: SpecReplayer = (spec, sl) => {
      const full = summary(sl, spec.instructions.includes("Cite a source") ? allPass : { t1: true });
      return spec.instructions.includes("Cite a source") ? { ...full, results: full.results.filter((x) => x.id !== "t1") } : full;
    };
    const r = await run(agent, lineage, replay);
    expect(r.outcome).toBe("rejected");
    expect(r.promotion?.evidence.stage).toBe("anti-forgetting");
    expect(lineage.nodes().length).toBe(before);
  });

  it("an empty held-out slice can never promote (fail closed, not vacuous-truth)", async () => {
    const { agent, lineage } = deployWithGenesis();
    const r = await run(agent, lineage, replayer({}, allPass), { heldOut: { tasks: [] } });
    expect(r.outcome).not.toBe("promoted");
    expect(r.agent.activeVersion).toBe("v0");
  });

  it("a replayer that throws is a rejection with the error in evidence and NO lineage node written", async () => {
    const { agent, lineage } = deployWithGenesis();
    const before = lineage.nodes().length;
    const r = await run(agent, lineage, () => { throw new Error("sandbox unavailable"); });
    expect(r.outcome).toBe("rejected");
    expect(r.promotion?.evidence.error).toContain("sandbox unavailable");
    expect(lineage.nodes().length).toBe(before);
    expect(r.agent.activeVersion).toBe("v0");
  });

  it("a lease whose acquire() rejects surfaces the error and changes nothing", async () => {
    const { agent, lineage } = deployWithGenesis();
    const lease: CycleLease = { acquire: async () => { throw new Error("lease backend down"); } };
    await expect(run(agent, lineage, replayer({ t1: true }, allPass), { lease })).rejects.toThrow("lease backend down");
    expect(agent.activeVersion).toBe("v0");
  });

  it("an async lease is awaited: false defers the whole cycle", async () => {
    const { agent, lineage } = deployWithGenesis();
    const r = await run(agent, lineage, replayer({ t1: true }, allPass), { lease: { acquire: async () => false } });
    expect(r.outcome).toBe("lease-held");
  });

  it("a stricter robustThreshold rejects the same evidence a lenient one promotes", async () => {
    const replay = replayer({ t1: true, t2: false, t3: false, t4: false, t5: false }, { t1: true, t2: true, t3: true, t4: true, t5: false });
    const lenient = deployWithGenesis();
    const strict = deployWithGenesis();
    const a = await run(lenient.agent, lenient.lineage, replay, { promotionDeps: { ...promotionDeps(lenient.lineage, replay), robustThreshold: 0.5 } });
    const b = await run(strict.agent, strict.lineage, replay, { promotionDeps: { ...promotionDeps(strict.lineage, replay), robustThreshold: 0.9999 } });
    expect(a.outcome).toBe("promoted");
    expect(b.outcome).toBe("rejected");
  });

  it("two successive promotions chain v0 -> v1 -> v2 in the lineage, and rollback to v0 restores the genesis spec exactly", async () => {
    const { agent, lineage } = deployWithGenesis();
    const first = await run(agent, lineage, replayer({ t1: true }, allPass));
    expect(first.outcome).toBe("promoted");
    const v1 = first.agent;
    // The second cycle must start from the promoted agent and, for the gate, beat IT: make the candidate strictly better.
    const second = await runDeployedAgentCycle({
      agent: v1, store: storeWithWeakness(v1), heldOut: slice(["t1"]), cycleKey: "k2",
      improvementDeps: { ...improvementDeps, criteria: { errorClassThreshold: 2, instructionGuards: { hallucination: "Cite a source for every claim. Quote it." } } },
      promotionDeps: promotionDeps(lineage, (spec, sl) => summary(sl, spec.instructions.includes("Quote it") ? allPass : { t1: true, t2: true }))
    });
    expect(second.outcome).toBe("promoted");
    expect(lineage.verify()).toEqual({ ok: true, tampered: [] });
    const nodes = lineage.nodes();
    expect(nodes.length).toBe(3);
    expect(nodes[0]!.id).toBe("v0");
    expect(second.agent.activeVersion).not.toBe(v1.activeVersion);
    const last = nodes[2]!;
    expect(last.parents).toEqual([v1.activeVersion]);
    const back = rollback(second.agent, "v0", lineage).agent;
    expect(back.activeVersion).toBe("v0");
    expect(back.spec).toBe(agent.spec);
  });
});

/**
 * living-agent-runtime.test.ts — Phase 4 END-TO-END (omega-living-agents).
 *
 * Proves the deployment runtime COMPOSES the REAL Phase 2 (runImprovementCycle) + REAL Phase 3 (evaluatePromotion)
 * + the exactly-once lease — driven only by injected deps (no stubbed phases). Order: failure/fallback FIRST.
 * The candidate is built by Phase 2 from a graded experience whose weakness yields the SAME spec change the gate's
 * replayer keys on ("Cite a source…"), so active vs candidate are distinguished without a model.
 */

import { describe, expect, it } from "vitest";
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

describe("living-agent-runtime — Phase 4 e2e (compose Phase 1-3 + exactly-once)", () => {
  it("LEASE-HELD: a held lease makes the cycle a no-op (no double-run), agent unchanged", async () => {
    const { agent, lineage } = deployWithGenesis();
    const held: CycleLease = { acquire: () => false };
    const r = await runDeployedAgentCycle({ agent, store: storeWithWeakness(agent), heldOut: slice(["t1"]), cycleKey: "k", improvementDeps, promotionDeps: promotionDeps(lineage, replayer({}, {})), lease: held });
    expect(r.outcome).toBe("lease-held");
    expect(r.agent.activeVersion).toBe("v0");
  });

  it("NOT-DUE: an agent that is not due does no work", async () => {
    const { agent, lineage } = deployWithGenesis();
    const r = await runDeployedAgentCycle({ agent, store: storeWithWeakness(agent), heldOut: slice(["t1"]), cycleKey: "k", improvementDeps: { ...improvementDeps, dueDecider: () => ({ due: false }) }, promotionDeps: promotionDeps(lineage, replayer({}, {})) });
    expect(r.outcome).toBe("not-due");
    expect(r.agent.activeVersion).toBe("v0");
  });

  it("NO-CANDIDATE: due but no usable experience ⇒ no candidate, agent unchanged", async () => {
    const { agent, lineage } = deployWithGenesis();
    const r = await runDeployedAgentCycle({ agent, store: new AgentExperienceStore(), heldOut: slice(["t1"]), cycleKey: "k", improvementDeps, promotionDeps: promotionDeps(lineage, replayer({}, {})) });
    expect(r.outcome).toBe("no-candidate");
    expect(r.agent.activeVersion).toBe("v0");
  });

  it("FAILURE-PATH (load-bearing): a candidate that REGRESSES a past-passing task is REJECTED, activeVersion unchanged", async () => {
    const { agent, lineage } = deployWithGenesis();
    // active passes t1 (past-passing) + t2; candidate FAILS t1 → anti-forgetting rejects.
    const replay = replayer({ t1: true, t2: true }, { t1: false, t2: true, t3: true, t4: true, t5: true });
    const r = await runDeployedAgentCycle({ agent, store: storeWithWeakness(agent), heldOut: slice(["t1"]), cycleKey: "k", improvementDeps, promotionDeps: promotionDeps(lineage, replay) });
    expect(r.outcome).toBe("rejected");
    expect(r.promotion?.decision).toBe("reject");
    expect(r.agent.activeVersion).toBe("v0"); // unchanged — anti-forgetting blocked the regressor
  });

  it("HAPPY: a robustly-better candidate is PROMOTED — activeVersion advances + a lineage node is written", async () => {
    const { agent, lineage } = deployWithGenesis();
    // active 1/5 (only t1), candidate 5/5; t1 (past-passing) not regressed → promote.
    const replay = replayer({ t1: true }, { t1: true, t2: true, t3: true, t4: true, t5: true });
    const r = await runDeployedAgentCycle({ agent, store: storeWithWeakness(agent), heldOut: slice(["t1"]), cycleKey: "k", improvementDeps, promotionDeps: promotionDeps(lineage, replay) });
    expect(r.outcome).toBe("promoted");
    expect(r.promotion?.decision).toBe("promote");
    expect(r.agent.activeVersion).not.toBe("v0"); // advanced
    expect(r.agent.activeVersion).toBe(r.promotion?.lineageNode?.id);
    expect(r.agent.spec).toContain("Cite a source"); // the promoted spec carries the change (lossless)
  });

  it("EXACTLY-ONCE: re-running the same cycleKey under one lease does NOT double-promote", async () => {
    const { agent, lineage } = deployWithGenesis();
    const replay = replayer({ t1: true }, { t1: true, t2: true, t3: true, t4: true, t5: true });
    const lease = onceLease();
    const first = await runDeployedAgentCycle({ agent, store: storeWithWeakness(agent), heldOut: slice(["t1"]), cycleKey: "cycle-1", improvementDeps, promotionDeps: promotionDeps(lineage, replay), lease });
    expect(first.outcome).toBe("promoted");
    const second = await runDeployedAgentCycle({ agent, store: storeWithWeakness(agent), heldOut: slice(["t1"]), cycleKey: "cycle-1", improvementDeps, promotionDeps: promotionDeps(lineage, replay), lease });
    expect(second.outcome).toBe("lease-held"); // no second promotion
  });
});

// Living agents through the service facade: double deploys, key hygiene, concurrent ticks, promotion
// across several cycles, tenant isolation, and the experience store's own input rules.
import { describe, expect, it } from "vitest";
import { LivingAgentService, AgentNotDeployedError, type DeployInput } from "./living-agent-service.js";
import { AgentExperienceStore } from "./deployed-agent.js";
import type { SpecReplayer, HeldOutSlice } from "./agent-version-promotion.js";
import type { BayesianSampler } from "./bayesian-population-improvement.js";
import type { HeldOutEvalResult, HeldOutEvalSummary } from "./held-out-eval.js";

const AT = "2026-06-22T00:00:00.000Z";
const IDS = ["t1", "t2", "t3", "t4", "t5"] as const;
class Seeded implements BayesianSampler {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  uniform(): number { this.s = (Math.imul(this.s, 1_664_525) + 1_013_904_223) >>> 0; return (this.s + 1) / 4_294_967_297; }
}
const heldOut = (): HeldOutSlice => ({ tasks: IDS.map((id) => ({ id, question: `q-${id}`, reference: `g-${id}`, capability: "c", pastPassing: id === "t1" })) });
const summary = (sl: HeldOutSlice, pass: (id: string) => boolean): HeldOutEvalSummary => {
  const results: HeldOutEvalResult[] = sl.tasks.map((t) => ({ id: t.id, proven: pass(t.id), answer: "", evidence: "" }));
  const passed = results.filter((r) => r.proven).length;
  return { total: results.length, passed, passRate: results.length ? passed / results.length : 0, byLevel: {}, calibration: { meanConfidencePass: null, meanConfidenceFail: null, n: 0 }, results };
};
const GUARD = "Cite a source for every claim.";
const improving: SpecReplayer = (spec, sl) => summary(sl, (id) => (spec.instructions.includes("Cite a source") ? true : id === "t1"));

function input(over: Partial<DeployInput> = {}, replay: SpecReplayer = improving): DeployInput {
  return {
    agentId: "bot", tenantScope: "ten-a", spec: "Answer support questions.", successSignal: { kind: "accept-callback" }, createdAt: AT,
    improvementDeps: { dueDecider: () => ({ due: true }), criteria: { errorClassThreshold: 2, instructionGuards: { hallucination: GUARD } }, proposedAt: AT, consolidateOptions: { now: AT, idFactory: (p: string, i: number) => `${p}_${i}` } },
    promotionDeps: { replay, sampler: new Seeded(42), posteriorDraws: 4096, at: AT },
    heldOut: heldOut(),
    ...over
  };
}
const weak = { input: "q", outcome: "failure" as const, executedScore: 0, at: AT, metadata: { weakness: { errorClasses: { hallucination: 3 } } } };

describe("deploy", () => {
  it("a second deploy of the same tenant and agent is refused and the first one keeps its history", () => {
    const s = new LivingAgentService();
    s.deploy(input());
    s.record("ten-a", "bot", weak);
    expect(() => s.deploy(input({ spec: "A different spec." }))).toThrow(/already deployed/);
    expect(s.agent("ten-a", "bot")!.spec).toBe("Answer support questions.");
    expect(s.history("ten-a", "bot").scoreOverTime[0]!.graded).toBe(1);
  });

  it("the same agent id in another tenant is a separate deployment", () => {
    const s = new LivingAgentService();
    s.deploy(input());
    expect(() => s.deploy(input({ tenantScope: "ten-b" }))).not.toThrow();
    s.record("ten-b", "bot", weak);
    expect(s.history("ten-a", "bot").scoreOverTime[0]!.graded).toBe(0);
    expect(s.history("ten-b", "bot").scoreOverTime[0]!.graded).toBe(1);
  });

  it("padding in the ids is trimmed on deploy and on every later call", () => {
    const s = new LivingAgentService();
    s.deploy(input({ agentId: " bot ", tenantScope: " ten-a " }));
    expect(() => s.record(" ten-a ", " bot ", weak)).not.toThrow();
    expect(s.history("ten-a", "bot").versions).toHaveLength(1);
    expect(s.agent(" ten-a", "bot ")).toBeDefined();
  });

  it("invalid deploys are refused with the missing field named", () => {
    const s = new LivingAgentService();
    expect(() => s.deploy(input({ agentId: " " }))).toThrow(/agentId/);
    expect(() => s.deploy(input({ tenantScope: "" }))).toThrow(/tenantScope/);
    expect(() => s.deploy(input({ spec: "" }))).toThrow(/spec/);
    expect(() => s.deploy(input({ successSignal: { kind: "vibes" } as never }))).toThrow(/successSignal/);
    expect(() => s.deploy(input({ successSignal: { kind: "test-command", command: "  " } }))).toThrow(/command/);
  });

  it("record, history and agent for an unknown agent fail closed, naming the tenant and agent", () => {
    const s = new LivingAgentService();
    expect(() => s.record("t", "x", weak)).toThrow(AgentNotDeployedError);
    expect(() => s.history("t", "x")).toThrow(/"x".*"t"/);
    expect(s.agent("t", "x")).toBeUndefined();
  });
});

describe("ticks", () => {
  it("a weak agent is promoted on the first tick; the history shows genesis then the new version with its parent", async () => {
    const s = new LivingAgentService();
    s.deploy(input());
    s.record("ten-a", "bot", weak);
    const [out] = await s.tick({ epoch: "e1" });
    expect(out).toMatchObject({ outcome: "promoted", version: expect.not.stringMatching(/^v0$/) });
    const h = s.history("ten-a", "bot");
    expect(h.versions).toHaveLength(2);
    expect(h.versions[1]).toMatchObject({ parent: "v0", isActive: true });
    expect(h.versions[0]!.isActive).toBe(false);
    expect(s.agent("ten-a", "bot")!.spec).toContain(GUARD);
    expect(h.currentVersion).toBe(out!.version);
  });

  it("a promoted fallback tool becomes part of the deployed agent, survives, and is not proposed again", async () => {
    const s = new LivingAgentService();
    const toolsInput = input({ tools: ["lookup"] });
    toolsInput.improvementDeps = { ...toolsInput.improvementDeps, criteria: { toolFailureThreshold: 1, fallbackTools: { lookup: "lookup_backup" } } };
    s.deploy({ ...toolsInput, promotionDeps: { ...toolsInput.promotionDeps, replay: (spec, sl) => summary(sl, (id) => (spec.tools ?? []).includes("lookup_backup") || id === "t1") } });
    s.record("ten-a", "bot", { input: "q", outcome: "failure", executedScore: 0, at: AT, metadata: { weakness: { toolFailures: { lookup: 2 } } } });
    const [first] = await s.tick({ epoch: "e1" });
    expect(first!.outcome).toBe("promoted");
    expect(s.agent("ten-a", "bot")!.tools).toEqual(["lookup", "lookup_backup"]);
    const [second] = await s.tick({ epoch: "e2" });
    expect(second!.outcome).not.toBe("promoted");
    expect(s.history("ten-a", "bot").versions).toHaveLength(2);
  });

  it("with nothing to learn from, the tick leaves the agent at genesis", async () => {
    const s = new LivingAgentService();
    s.deploy(input());
    const [out] = await s.tick({ epoch: "e1" });
    expect(out).toMatchObject({ outcome: "no-candidate", version: "v0" });
    expect(s.history("ten-a", "bot").versions).toHaveLength(1);
  });

  it("two ticks at once cannot promote the same agent twice: exactly one promotion, two lineage nodes", async () => {
    const s = new LivingAgentService();
    s.deploy(input());
    s.record("ten-a", "bot", weak);
    const [a, b] = await Promise.all([s.tick({ epoch: "e1" }), s.tick({ epoch: "e2" })]);
    const outcomes = [...a!, ...b!].map((o) => o.outcome);
    expect(outcomes.filter((o) => o === "promoted")).toHaveLength(1);
    expect(s.history("ten-a", "bot").versions).toHaveLength(2);
  });

  it("a replayer that throws for one agent marks only that agent errored; the others still improve", async () => {
    const s = new LivingAgentService();
    s.deploy(input({ agentId: "ok" }));
    s.deploy(input({ agentId: "boom" }, () => { throw new Error("replay down"); }));
    s.record("ten-a", "ok", weak);
    s.record("ten-a", "boom", weak);
    const outs = await s.tick({ epoch: "e1" });
    const by = Object.fromEntries(outs.map((o) => [o.agentId, o]));
    expect(by.ok!.outcome).toBe("promoted");
    expect(["rejected", "errored"]).toContain(by.boom!.outcome);
    expect(s.agent("ten-a", "boom")!.activeVersion).toBe("v0");
  });

  it("a lease that is already held makes the whole tick a no-op for every agent", async () => {
    const s = new LivingAgentService();
    s.deploy(input());
    s.deploy(input({ agentId: "two" }));
    s.record("ten-a", "bot", weak);
    const outs = await s.tick({ epoch: "e1", lease: { acquire: () => false } });
    expect(outs.map((o) => o.outcome)).toEqual(["lease-held", "lease-held"]);
    expect(s.agent("ten-a", "bot")!.activeVersion).toBe("v0");
  });

  it("the lease is claimed per agent and epoch: the key names both", async () => {
    const s = new LivingAgentService();
    s.deploy(input());
    const keys: string[] = [];
    await s.tick({ epoch: "2026-W41", lease: { acquire: (k) => { keys.push(k); return true; } } });
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain("bot");
    expect(keys[0]).toContain("ten-a");
    expect(keys[0]!.endsWith("@2026-W41")).toBe(true);
  });

  it("after a promotion new runs are recorded on the NEW version and do not count toward the old one", async () => {
    const s = new LivingAgentService();
    s.deploy(input());
    s.record("ten-a", "bot", weak);
    await s.tick({ epoch: "e1" });
    s.record("ten-a", "bot", { input: "q2", outcome: "success", executedScore: 1, at: AT });
    const h = s.history("ten-a", "bot");
    expect(h.scoreOverTime.map((x) => [x.graded])).toEqual([[1], [1]]);
    expect(h.versions[0]!.score.rate).toBe(0);
    expect(h.versions[1]!.score.rate).toBe(1);
  });
});

describe("AgentExperienceStore input rules", () => {
  const base = { agentId: "a", tenantScope: "t", version: "v0", input: "i", outcome: "success" as const, at: AT };

  it("a non-finite score is not a grade: the run is recorded but ungraded, and the success rate ignores it", () => {
    const st = new AgentExperienceStore();
    st.append({ ...base, executedScore: Number.NaN });
    st.append({ ...base, executedScore: Number.POSITIVE_INFINITY });
    st.append({ ...base, executedScore: 1 });
    expect(st.successRate("t", "a")).toEqual({ graded: 1, passed: 1, rate: 1 });
    expect(st.size).toBe(3);
  });

  it("an outcome that is not success, failure or unknown is refused", () => {
    expect(() => new AgentExperienceStore().append({ ...base, outcome: "maybe" as never })).toThrow(/outcome/);
  });

  it("reads are tenant-scoped, and a blank tenant reads nothing", () => {
    const st = new AgentExperienceStore();
    st.append(base);
    st.append({ ...base, tenantScope: "u" });
    expect(st.read("t")).toHaveLength(1);
    expect(st.read("")).toEqual([]);
    expect(st.read("t", { outcome: "failure" })).toEqual([]);
  });

  it("serialize then load restores every entry; a corrupt or wrong-version payload is refused", () => {
    const st = new AgentExperienceStore();
    st.append({ ...base, executedScore: 1, metadata: { k: [1, 2] } });
    const again = AgentExperienceStore.load(st.serialize());
    expect(again.read("t")).toEqual(st.read("t"));
    const good = { agentId: "a", tenantScope: "t", outcome: "passed" };
    for (const bad of [{ ...good, outcome: "bogus" }, { ...good, tenantScope: "  " }, { ...good, agentId: 7 }, null]) {
      expect(() => AgentExperienceStore.load(JSON.stringify({ v: 1, entries: [bad] }))).toThrow(/corrupt/);
    }
    expect(() => AgentExperienceStore.load("{")).toThrow();
    expect(() => AgentExperienceStore.load(JSON.stringify({ v: 2, entries: [] }))).toThrow(/corrupt/);
    expect(() => AgentExperienceStore.load(JSON.stringify({ v: 1, entries: "x" }))).toThrow(/corrupt/);
  });
});

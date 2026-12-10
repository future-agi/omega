// A quarantined context repair policy's notice stays within one org (lead ruling 51(4); final re-check
// MEDIUM-2, widened by HIGH-3): it is given only to runs of the org of the context record the policy
// prefers, and to runs with no org when that record has none. An org-a policy's policy id, record id and
// application id never reach an org-b run, also one that org-b's own policy shapes (probes P3 and P3b);
// org-a runs still get their notice, and runs with no org get only the notices of policies whose
// preferred context has no org.
// Deterministic: in-memory stores, the echo model, scripted fixtures; no network, no model call.
import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import {
  InMemoryContextRepairPolicyStore,
  InMemoryContextVersionRegistry,
  applyContextVersionRepairPolicy,
  compareContextVersionRepair,
  createContextVersionRepairOptimizationPlan,
  planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan,
  type ContextRepairPolicyCreateInput,
  type ContextRepairPolicyRecord,
  type ContextVersionRecord
} from "./contexts.js";
import { InMemoryMemoryStore, InMemoryTraceSink, buildContextPack, type MemoryRecord } from "./index.js";
import type { RuntimeContext } from "./types.js";

const QUESTION = "How long do refunds take?";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function world() {
  const memory = new InMemoryMemoryStore();
  const contextVersions = new InMemoryContextVersionRegistry();
  const support = agent({ id: "support", name: "Support", instructions: "x", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } });
  const put = (content: string): Promise<MemoryRecord> => memory.put({ scope: "agent", agentId: "support", kind: "semantic", content, tags: [], importance: 0.8 });
  const m1 = await put("Refunds take 5 days to arrive.");
  const m2 = await put("Escalate payouts above 500 USD to a manager.");
  let captures = 0;
  const capture = (records: readonly MemoryRecord[], orgId: string | undefined): Promise<ContextVersionRecord> => {
    captures += 1;
    const context: RuntimeContext = { runId: `run_notice_${captures}`, traceId: "trace_notice", agent: support.spec, sessionId: "session_notice", ...(orgId !== undefined ? { orgId } : {}) };
    return contextVersions.capture({ pack: buildContextPack(records.map((record) => ({ record, score: 1 })), { query: QUESTION }), agent: support.spec, context, source: "manual" });
  };
  /** capture (before, after) in `orgId` -> repair-apply -> the promotion's create input, bound to `after` unless `bind` is false. */
  const promotion = async (orgId: string | undefined, policyId: string, at: string, bind = true): Promise<ContextRepairPolicyCreateInput> => {
    const before = await capture([m1], orgId);
    const after = await capture([m1, m2], orgId);
    const comparison = compareContextVersionRepair(before, after, { maxOmitted: 0, minAddedRefs: 1, generatedAt: at });
    const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5, generatedAt: at });
    const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
      generatedAt: at,
      reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
      completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
      rehearsalEvidenceRefs: [`rehearsal_${at}`]
    });
    const application = applyContextVersionRepairPolicy(rehearsal, { generatedAt: at, actorId: "ops", applicationEvidenceRefs: [`review_${at}`] });
    const planned = planContextRepairPolicyPromotion({ application, status: "promoted", reviewerId: "ops", policyId, ...(bind ? { capture: after } : {}) });
    expect(planned.ready).toBe(true);
    return planned.createInput!;
  };
  return { memory, contextVersions, support, promotion };
}

type World = Awaited<ReturnType<typeof world>>;

/** One run of the agent; its context record, its memory.recalled notices and every trace event of the run as JSON. */
async function run(w: World, store: InMemoryContextRepairPolicyStore, orgId?: string) {
  const trace = new InMemoryTraceSink();
  const app = createOmega({ agents: [w.support], memory: w.memory, contextVersions: w.contextVersions, contextRepairPolicies: store, trace });
  const output = await app.run({ input: QUESTION, ...(orgId !== undefined ? { orgId } : {}) });
  const [record] = await w.contextVersions.list({ runId: output.id });
  const events = trace.events.filter((event) => event.runId === output.id);
  const recalled = events.find((event) => event.kind === "memory.recalled");
  const notices = (recalled?.data["repairPolicyNotices"] as Array<Record<string, unknown>> | undefined) ?? [];
  return { applied: record?.repairPolicy?.policyRecordId, notices: notices.map((notice) => notice["policyRecordId"]), reasons: notices.map((notice) => notice["reason"]), json: JSON.stringify(events) };
}

/** Org a's quarantined policy (its binding names another context record: binding_mismatch) and a legacy policy with no org and no binding. */
async function quarantined(w: World, store: InMemoryContextRepairPolicyStore): Promise<{ orgA: ContextRepairPolicyRecord; legacy: ContextRepairPolicyRecord }> {
  const input = await w.promotion("org-a", "orga-only-policy", "2030-06-01T00:00:00.000Z");
  const orgA = await store.save({ ...input, binding: { ...input.binding!, contextRecordId: "ctxrec_other" } });
  await pause(5);
  const legacy = await store.save(await w.promotion(undefined, "legacy-no-org", "2030-06-02T00:00:00.000Z", false));
  expect(orgA.binding?.orgId).toBe("org-a");
  expect(legacy.binding).toBeUndefined();
  return { orgA, legacy };
}

function expectNoTrace(json: string, record: ContextRepairPolicyRecord): void {
  expect(json).not.toContain(record.id);
  expect(json).not.toContain(record.policyId);
  expect(json).not.toContain(record.applicationId);
}

describe("a quarantined policy's notice reaches only runs of the org of the context it prefers", () => {
  it("P3: an org-b run gets no notice of org a's quarantined policy, nor of a policy whose preferred context has no org", async () => {
    const w = await world();
    const store = new InMemoryContextRepairPolicyStore();
    const { orgA, legacy } = await quarantined(w, store);
    const orgB = await run(w, store, "org-b");
    expect(orgB.applied).toBeUndefined();
    expect(orgB.notices).toEqual([]);
    expectNoTrace(orgB.json, orgA);
    expectNoTrace(orgB.json, legacy);
  });

  it("P3b: an org-b run that org b's own policy shapes carries no other org's notice either", async () => {
    const w = await world();
    const store = new InMemoryContextRepairPolicyStore();
    const { orgA, legacy } = await quarantined(w, store);
    await pause(5);
    const own = await store.save(await w.promotion("org-b", "orgb-own", "2030-06-03T00:00:00.000Z"));
    const orgB = await run(w, store, "org-b");
    expect(orgB.applied).toBe(own.id);
    expect(orgB.notices).toEqual([]);
    expectNoTrace(orgB.json, orgA);
    expectNoTrace(orgB.json, legacy);
  });

  it("each run gets exactly the notices of its own org: org a's on an org-a run, the no-org policy's on a run with no org", async () => {
    const w = await world();
    const store = new InMemoryContextRepairPolicyStore();
    const { orgA, legacy } = await quarantined(w, store);
    const runA = await run(w, store, "org-a");
    expect(runA.notices).toEqual([orgA.id]);
    expect(runA.reasons).toEqual(["binding_mismatch"]);
    expectNoTrace(runA.json, legacy);
    const noOrg = await run(w, store);
    expect(noOrg.notices).toEqual([legacy.id]);
    expect(noOrg.reasons).toEqual(["unbound"]);
    expectNoTrace(noOrg.json, orgA);
  });

  it("control: an org-a run still gets org a's notice and a run with no org the no-org policy's, each with its re-promote command; neither is shaped", async () => {
    const w = await world();
    const store = new InMemoryContextRepairPolicyStore();
    const { orgA, legacy } = await quarantined(w, store);
    const runA = await run(w, store, "org-a");
    expect(runA.applied).toBeUndefined();
    expect(runA.notices).toContain(orgA.id);
    expect(runA.json).toContain(`omega context repair-policy-promote ${orgA.applicationId} --status promoted --policy-id ${orgA.policyId}`);
    const noOrg = await run(w, store);
    expect(noOrg.applied).toBeUndefined();
    expect(noOrg.notices).toContain(legacy.id);
    expect(noOrg.json).toContain(`omega context repair-policy-promote ${legacy.applicationId} --status promoted --policy-id ${legacy.policyId}`);
  });
});

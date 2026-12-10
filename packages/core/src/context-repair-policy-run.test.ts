// F-L03-03: a promoted context repair policy shapes the runs of its agent. capture -> repair-apply ->
// promote -> run: the run's context record cites the promoted policy and the agent receives the
// preferred context; rollback brings back the context of the restored version, and with no promoted
// policy left the run's context hash is the baseline's again.
// Deterministic: in-memory stores, a function model; no network.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import {
  FileContextRepairPolicyStore,
  FileContextVersionRegistry,
  InMemoryContextRepairPolicyStore,
  InMemoryContextVersionRegistry,
  applyContextRepairPolicyRollback,
  applyContextVersionRepairPolicy,
  compareContextVersionRepair,
  createContextVersionRepairOptimizationPlan,
  evaluateContextRepairPolicyRollbackRehearsal,
  planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan,
  type ContextRepairPolicyRecord,
  type ContextVersionRecord
} from "./contexts.js";
import { InMemoryMemoryStore, buildContextPack, type MemoryRecord } from "./index.js";
import { functionModel } from "./testing.js";
import type { ModelRequest } from "./types.js";

const QUESTION = "How long do refunds take?";

function systemText(request: ModelRequest): string {
  const first = request.messages[0];
  return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
}

async function promote(
  policies: Pick<InMemoryContextRepairPolicyStore, "save">,
  before: ContextVersionRecord,
  after: ContextVersionRecord,
  generatedAt: string,
  policyId?: string
): Promise<ContextRepairPolicyRecord> {
  const comparison = compareContextVersionRepair(before, after, { maxOmitted: 0, minAddedRefs: 1, generatedAt });
  const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5, generatedAt });
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
    generatedAt,
    reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
    completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
    rehearsalEvidenceRefs: [`rehearsal_${generatedAt}`]
  });
  const application = applyContextVersionRepairPolicy(rehearsal, {
    generatedAt,
    actorId: "context-reviewer",
    applicationEvidenceRefs: [`review_${generatedAt}`]
  });
  expect(application.applied).toBe(true);
  // `capture` binds the policy to the org and user of the context it prefers (here: none, as these runs).
  const promotion = planContextRepairPolicyPromotion({ application, capture: after, status: "promoted", reviewerId: "context-reviewer", ...(policyId !== undefined ? { policyId } : {}) });
  expect(promotion.ready).toBe(true);
  return policies.save(promotion.createInput!);
}

describe("promoted context repair policies shape runs", () => {
  it("a run cites the promoted policy, rollback restores the prior context and retiring restores the baseline", async () => {
    const memory = new InMemoryMemoryStore();
    const contextVersions = new InMemoryContextVersionRegistry();
    const policies = new InMemoryContextRepairPolicyStore();
    const support = agent({
      id: "support",
      name: "Support",
      instructions: "Answer from memory.",
      model: "ctx-model",
      tools: [],
      memory: { enabled: true, scopes: ["agent"], topK: 1 }
    });
    const put = (content: string): Promise<MemoryRecord> =>
      memory.put({ scope: "agent", agentId: "support", kind: "semantic", content, tags: [], importance: 0.8 });
    const m1 = await put("Refunds take 5 days to arrive.");
    const m2 = await put("Escalate payouts above 500 USD to a manager.");
    const m3 = await put("Finance owns chargeback disputes.");
    const prompts: string[] = [];
    const model = functionModel({
      id: "ctx-model",
      respond: (request: ModelRequest) => {
        prompts.push(systemText(request));
        return "ok";
      }
    });
    const app = createOmega({ providers: [model], agents: [support], memory, contextVersions, contextRepairPolicies: policies });

    const runRecord = async (): Promise<ContextVersionRecord> => {
      const output = await app.run(QUESTION);
      const records = await contextVersions.list({ runId: output.id });
      expect(records).toHaveLength(1);
      return records[0]!;
    };
    const capture = (records: readonly MemoryRecord[], label: string): Promise<ContextVersionRecord> =>
      contextVersions.capture({
        pack: buildContextPack(records.map((record) => ({ record, score: 1 })), { query: QUESTION }),
        agent: support.spec,
        source: "manual",
        label
      });

    // Baseline: no policy, the agent recalls its top-1 record only.
    const baseline = await runRecord();
    expect(baseline.version.refs.map((ref) => ref.id)).toEqual([m1.id]);
    expect(baseline.repairPolicy).toBeUndefined();

    // Repair 1 (capture, repair-apply, promote): the reviewed context adds m2.
    const repaired = await capture([m1, m2], "repaired");
    const v1 = await promote(policies, baseline, repaired, "2030-01-01T00:00:00.000Z");
    const underV1 = await runRecord();
    expect(underV1.repairPolicy).toMatchObject({ policyRecordId: v1.id, policyId: v1.policyId, version: 1, preferredContextRecordId: repaired.id });
    expect(underV1.version.refs.map((ref) => ref.id)).toEqual([m1.id, m2.id]);
    expect(underV1.contextVersionId).not.toBe(baseline.contextVersionId);
    expect(prompts.at(-1)).toContain("Escalate payouts above 500 USD");

    // Repair 2 supersedes v1: the reviewed context adds m3.
    const repairedAgain = await capture([m1, m2, m3], "repaired-again");
    const v2 = await promote(policies, repaired, repairedAgain, "2030-01-02T00:00:00.000Z");
    const underV2 = await runRecord();
    expect(underV2.repairPolicy).toMatchObject({ policyRecordId: v2.id, version: 2 });
    expect(underV2.version.refs.map((ref) => ref.id)).toEqual([m1.id, m2.id, m3.id]);

    // Rollback v2 -> v1: runs get v1's context back, byte for byte.
    const current = (await policies.get(v2.id))!;
    const previous = (await policies.get(v1.id))!;
    const rehearsal = evaluateContextRepairPolicyRollbackRehearsal(current, previous);
    const rollback = applyContextRepairPolicyRollback(current, previous, rehearsal, { execute: true, approved: true, approvedBy: "context-reviewer" });
    expect(rollback.status).toBe("applied");
    await policies.promote(rollback.restoredPolicy!.id, { reviewerId: "context-reviewer" });
    await policies.retire(rollback.retiredPolicy!.id, { reviewerId: "context-reviewer" });
    const afterRollback = await runRecord();
    expect(afterRollback.repairPolicy).toMatchObject({ policyRecordId: v1.id, version: 1 });
    expect(afterRollback.contextVersionId).toBe(underV1.contextVersionId);

    // No promoted policy left: the run's context hash is the baseline's again.
    await policies.retire(v1.id, { reviewerId: "context-reviewer" });
    const restored = await runRecord();
    expect(restored.repairPolicy).toBeUndefined();
    expect(restored.contextVersionId).toBe(baseline.contextVersionId);
    expect(prompts.at(-1)).not.toContain("Escalate payouts above 500 USD");
  });

  it("a policy promoted into the file stores shapes the runs of a later app that opens the same files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-repair-policy-"));
    const memory = new InMemoryMemoryStore();
    const support = agent({ id: "support", name: "Support", instructions: "x", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } });
    const m1 = await memory.put({ scope: "agent", agentId: "support", kind: "semantic", content: "Refunds take 5 days to arrive.", tags: [], importance: 0.8 });
    const m2 = await memory.put({ scope: "agent", agentId: "support", kind: "semantic", content: "Escalate payouts above 500 USD.", tags: [], importance: 0.8 });
    const writerVersions = new FileContextVersionRegistry(join(dir, "contexts.json"));
    const before = await writerVersions.capture({ pack: buildContextPack([{ record: m1, score: 1 }], { query: QUESTION }), agent: support.spec, source: "manual" });
    const after = await writerVersions.capture({ pack: buildContextPack([{ record: m1, score: 1 }, { record: m2, score: 1 }], { query: QUESTION }), agent: support.spec, source: "manual" });
    const promoted = await promote(new FileContextRepairPolicyStore(join(dir, "policies.json")), before, after, "2030-01-04T00:00:00.000Z");

    const contextVersions = new FileContextVersionRegistry(join(dir, "contexts.json"));
    const app = createOmega({ agents: [support], memory, contextVersions, contextRepairPolicies: new FileContextRepairPolicyStore(join(dir, "policies.json")) });
    const output = await app.run(QUESTION);
    const [record] = await contextVersions.list({ runId: output.id });
    expect(record?.repairPolicy).toMatchObject({ policyRecordId: promoted.id, preferredContextRecordId: after.id, missingRefs: 0 });
    expect(record?.version.refs.map((ref) => ref.id)).toEqual([m1.id, m2.id]);
  });

  it("a policy store that cannot be read fails the run before its first model call", async () => {
    let modelCalls = 0;
    const model = functionModel({ id: "counted", respond: () => { modelCalls += 1; return "ok"; } });
    const support = agent({ id: "support", name: "Support", instructions: "x", model: "counted", tools: [], memory: { enabled: true, scopes: ["agent"] } });
    const broken = new InMemoryContextRepairPolicyStore();
    broken.list = async () => {
      throw new Error("policy store offline");
    };
    const app = createOmega({ providers: [model], agents: [support], contextRepairPolicies: broken });
    await expect(app.run(QUESTION)).rejects.toThrow("policy store offline");
    expect(modelCalls).toBe(0);
  });

  it("of two promoted policies of one agent, the most recently updated shapes the run", async () => {
    const memory = new InMemoryMemoryStore();
    const contextVersions = new InMemoryContextVersionRegistry();
    const policies = new InMemoryContextRepairPolicyStore();
    const support = agent({ id: "support", name: "Support", instructions: "x", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } });
    const put = (content: string): Promise<MemoryRecord> =>
      memory.put({ scope: "agent", agentId: "support", kind: "semantic", content, tags: [], importance: 0.8 });
    const m1 = await put("Refunds take 5 days to arrive.");
    const m2 = await put("Escalate payouts above 500 USD.");
    const m3 = await put("Finance owns chargeback disputes.");
    const capture = (records: readonly MemoryRecord[]): Promise<ContextVersionRecord> =>
      contextVersions.capture({ pack: buildContextPack(records.map((record) => ({ record, score: 1 })), { query: QUESTION }), agent: support.spec, source: "manual" });
    const before = await capture([m1]);
    const older = await promote(policies, before, await capture([m1, m2]), "2030-01-06T00:00:00.000Z", "older");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = await promote(policies, before, await capture([m1, m3]), "2030-01-06T00:00:00.000Z", "newer");
    expect((await policies.list({ status: "promoted" })).map((policy) => policy.id).sort()).toEqual([older.id, newer.id].sort());
    expect(newer.updatedAt > older.updatedAt).toBe(true);
    const app = createOmega({ agents: [support], memory, contextVersions, contextRepairPolicies: policies });
    const output = await app.run(QUESTION);
    const [record] = await contextVersions.list({ runId: output.id });
    expect(record?.repairPolicy).toMatchObject({ policyId: "newer", policyRecordId: newer.id });
    expect(record?.version.refs.map((ref) => ref.id)).toEqual([m1.id, m3.id]);
  });

  it("a record of another user that the preferred context names is withheld and counted in missingRefs", async () => {
    const memory = new InMemoryMemoryStore();
    const contextVersions = new InMemoryContextVersionRegistry();
    const policies = new InMemoryContextRepairPolicyStore();
    const support = agent({ id: "support", name: "Support", instructions: "x", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } });
    const put = (content: string, ownerId: string): Promise<MemoryRecord> =>
      memory.put({ scope: "agent", agentId: "support", ownerId, kind: "semantic", content, tags: [], importance: 0.8 });
    const mine = await put("Refunds take 5 days to arrive.", "u1");
    const theirs = await put("Escalate payouts above 500 USD.", "u2");
    const before = await contextVersions.capture({ pack: buildContextPack([{ record: mine, score: 1 }], { query: QUESTION }), agent: support.spec, source: "manual" });
    const after = await contextVersions.capture({ pack: buildContextPack([{ record: mine, score: 1 }, { record: theirs, score: 1 }], { query: QUESTION }), agent: support.spec, source: "manual" });
    const promoted = await promote(policies, before, after, "2030-01-05T00:00:00.000Z");
    const app = createOmega({ agents: [support], memory, contextVersions, contextRepairPolicies: policies });
    const output = await app.run({ input: QUESTION, userId: "u1" });
    const [record] = await contextVersions.list({ runId: output.id });
    expect(record?.repairPolicy).toMatchObject({ policyRecordId: promoted.id, missingRefs: 1 });
    expect(record?.version.refs.map((ref) => ref.id)).toEqual([mine.id]);
  });

  it("a promoted policy whose preferred context belongs to another agent does not shape the run", async () => {
    const memory = new InMemoryMemoryStore();
    const contextVersions = new InMemoryContextVersionRegistry();
    const policies = new InMemoryContextRepairPolicyStore();
    const other = agent({ id: "other", name: "Other", instructions: "x", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } });
    const support = agent({ id: "support", name: "Support", instructions: "x", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } });
    const r1 = await memory.put({ scope: "agent", agentId: "other", kind: "semantic", content: "Refunds take 5 days.", tags: [], importance: 0.8 });
    const r2 = await memory.put({ scope: "agent", agentId: "other", kind: "semantic", content: "Escalate payouts.", tags: [], importance: 0.8 });
    const before = await contextVersions.capture({ pack: buildContextPack([{ record: r1, score: 1 }], { query: QUESTION }), agent: other.spec, source: "manual" });
    const after = await contextVersions.capture({ pack: buildContextPack([{ record: r1, score: 1 }, { record: r2, score: 1 }], { query: QUESTION }), agent: other.spec, source: "manual" });
    await promote(policies, before, after, "2030-01-03T00:00:00.000Z");
    const app = createOmega({ agents: [support], memory, contextVersions, contextRepairPolicies: policies });
    const output = await app.run(QUESTION);
    const [record] = await contextVersions.list({ runId: output.id });
    expect(record?.repairPolicy).toBeUndefined();
    expect(record?.version.refs).toEqual([]);
  });
});

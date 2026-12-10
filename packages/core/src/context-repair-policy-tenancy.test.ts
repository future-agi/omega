// Tenancy of promoted context repair policies (lead ruling 51(4), cross-tenant): a policy is bound at
// promotion to the org of the capture it prefers, and to that capture's user when it had one. A run of
// another org never gets it (no opt-in changes that); a run of another user of the same org gets a
// user-bound policy only after an org admin's governed opt-in, whose receipt the record keeps. A stored
// policy with no binding (promoted before bindings existed) is quarantined: it shapes nothing, and the
// run's memory.recalled event and the record's text name the command that re-promotes it.
// Deterministic: in-memory and temp-dir stores, a function model, scripted fixtures; no network.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import * as contexts from "./contexts.js";
import {
  FileContextRepairPolicyStore,
  InMemoryContextRepairPolicyStore,
  InMemoryContextVersionRegistry,
  applyContextVersionRepairPolicy,
  compareContextVersionRepair,
  createContextVersionRepairOptimizationPlan,
  formatContextRepairPolicyRecord,
  planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan,
  type ContextRepairPolicyRecord,
  type ContextRepairPolicyStore,
  type ContextVersionRecord
} from "./contexts.js";
import { InMemoryMemoryStore, InMemoryTraceSink, buildContextPack, type MemoryRecord } from "./index.js";
import type { RuntimeContext } from "./types.js";

const QUESTION = "How long do refunds take?";
// Looked up at run time, so this file loads (and its cases fail one by one) at a commit without them.
const optIn = (contexts as Record<string, unknown>)["optInContextRepairPolicyAcrossUsers"] as
  | ((store: ContextRepairPolicyStore, input: Record<string, unknown>) => Promise<{ record: ContextRepairPolicyRecord; receipt: Record<string, unknown> }>)
  | undefined;

interface Fixture {
  readonly memory: InMemoryMemoryStore;
  readonly contextVersions: InMemoryContextVersionRegistry;
  readonly support: ReturnType<typeof agent>;
  readonly m1: MemoryRecord;
  readonly m2: MemoryRecord;
}

async function fixture(): Promise<Fixture> {
  const memory = new InMemoryMemoryStore();
  const contextVersions = new InMemoryContextVersionRegistry();
  const support = agent({ id: "support", name: "Support", instructions: "x", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } });
  const put = (content: string): Promise<MemoryRecord> =>
    memory.put({ scope: "agent", agentId: "support", kind: "semantic", content, tags: [], importance: 0.8 });
  const m1 = await put("Refunds take 5 days to arrive.");
  const m2 = await put("Escalate payouts above 500 USD to a manager.");
  return { memory, contextVersions, support, m1, m2 };
}

function captureContext(f: Fixture, records: readonly MemoryRecord[], identity: { orgId?: string; userId?: string }): Promise<ContextVersionRecord> {
  const context: RuntimeContext = {
    runId: `run_capture_${records.length}_${identity.orgId ?? "none"}_${identity.userId ?? "none"}`,
    traceId: "trace_capture",
    agent: f.support.spec,
    sessionId: "session_capture",
    ...(identity.orgId !== undefined ? { orgId: identity.orgId } : {}),
    ...(identity.userId !== undefined ? { userId: identity.userId } : {})
  };
  return f.contextVersions.capture({
    pack: buildContextPack(records.map((record) => ({ record, score: 1 })), { query: QUESTION }),
    agent: f.support.spec,
    context,
    source: "manual"
  });
}

/** capture (before, after) -> repair-apply -> promote, bound to `after` when `bind` is true. */
async function promote(
  store: Pick<ContextRepairPolicyStore, "save">,
  before: ContextVersionRecord,
  after: ContextVersionRecord,
  generatedAt: string,
  options: { readonly bind?: boolean; readonly policyId?: string } = {}
): Promise<ContextRepairPolicyRecord> {
  const comparison = compareContextVersionRepair(before, after, { maxOmitted: 0, minAddedRefs: 1, generatedAt });
  const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5, generatedAt });
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
    generatedAt,
    reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
    completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
    rehearsalEvidenceRefs: [`rehearsal_${generatedAt}`]
  });
  const application = applyContextVersionRepairPolicy(rehearsal, { generatedAt, actorId: "context-reviewer", applicationEvidenceRefs: [`review_${generatedAt}`] });
  expect(application.applied).toBe(true);
  const promotion = planContextRepairPolicyPromotion({
    application,
    status: "promoted",
    reviewerId: "context-reviewer",
    ...(options.policyId !== undefined ? { policyId: options.policyId } : {}),
    ...(options.bind === false ? {} : { capture: after })
  } as Parameters<typeof planContextRepairPolicyPromotion>[0]);
  expect(promotion.ready).toBe(true);
  return store.save(promotion.createInput!);
}

async function runRecord(
  app: ReturnType<typeof createOmega>,
  contextVersions: InMemoryContextVersionRegistry,
  input: { orgId?: string; userId?: string } = {}
): Promise<ContextVersionRecord> {
  const output = await app.run({ input: QUESTION, ...input });
  const [record] = await contextVersions.list({ runId: output.id });
  expect(record).toBeDefined();
  return record!;
}

describe("context repair policies are bound to the org and user of their capture", () => {
  it("a policy captured in org A shapes org A's runs and never a run of org B", async () => {
    const f = await fixture();
    const policies = new InMemoryContextRepairPolicyStore();
    const before = await captureContext(f, [f.m1], { orgId: "org-a" });
    const after = await captureContext(f, [f.m1, f.m2], { orgId: "org-a" });
    const policy = await promote(policies, before, after, "2030-02-01T00:00:00.000Z");
    const app = createOmega({ agents: [f.support], memory: f.memory, contextVersions: f.contextVersions, contextRepairPolicies: policies });

    const orgB = await runRecord(app, f.contextVersions, { orgId: "org-b" });
    expect(orgB.repairPolicy).toBeUndefined();
    expect(orgB.version.refs.map((ref) => ref.id)).toEqual([f.m1.id]);
    const noOrg = await runRecord(app, f.contextVersions);
    expect(noOrg.repairPolicy).toBeUndefined();
    const orgA = await runRecord(app, f.contextVersions, { orgId: "org-a" });
    expect(orgA.repairPolicy).toMatchObject({ policyRecordId: policy.id });
    expect(orgA.version.refs.map((ref) => ref.id)).toEqual([f.m1.id, f.m2.id]);
    // The binding the promotion recorded, from the capture it prefers.
    expect(after.orgId).toBe("org-a");
    expect(policy.binding).toMatchObject({ orgId: "org-a", contextRecordId: after.id });
    expect(policy.binding?.userId).toBeUndefined();
  });

  it("no opt-in reaches another org: an org B admin's opt-in on an org A policy is refused and org B's runs stay unshaped", async () => {
    const f = await fixture();
    const policies = new InMemoryContextRepairPolicyStore();
    const before = await captureContext(f, [f.m1], { orgId: "org-a", userId: "u1" });
    const after = await captureContext(f, [f.m1, f.m2], { orgId: "org-a", userId: "u1" });
    const policy = await promote(policies, before, after, "2030-02-02T00:00:00.000Z");
    const app = createOmega({ agents: [f.support], memory: f.memory, contextVersions: f.contextVersions, contextRepairPolicies: policies });
    expect((await runRecord(app, f.contextVersions, { orgId: "org-b", userId: "u1" })).repairPolicy).toBeUndefined();
    expect(optIn).toBeTypeOf("function");
    await expect(optIn!(policies, {
      policyRecordId: policy.id, actorId: "admin-b", actorRole: "org_admin", orgId: "org-b", approved: true
    })).rejects.toThrow(/stays within the policy's org/);
    expect((await policies.get(policy.id))?.crossUserOptIn).toBeUndefined();
    expect((await runRecord(app, f.contextVersions, { orgId: "org-b", userId: "u1" })).repairPolicy).toBeUndefined();
    // A same-org opt-in widens the policy to org A's users only, never to org B.
    await optIn!(policies, { policyRecordId: policy.id, actorId: "admin-a", actorRole: "org_admin", orgId: "org-a", approved: true });
    expect((await runRecord(app, f.contextVersions, { orgId: "org-b", userId: "u2" })).repairPolicy).toBeUndefined();
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a", userId: "u2" })).repairPolicy).toMatchObject({ policyRecordId: policy.id });
  });

  it("a user-bound policy shapes only its user's runs until an org admin opts it in, and the opt-in leaves a receipt (file store)", async () => {
    const f = await fixture();
    const dir = mkdtempSync(join(tmpdir(), "omega-policy-tenancy-"));
    const file = join(dir, "context-repair-policy-records.json");
    const before = await captureContext(f, [f.m1], { orgId: "org-a", userId: "u1" });
    const after = await captureContext(f, [f.m1, f.m2], { orgId: "org-a", userId: "u1" });
    const policy = await promote(new FileContextRepairPolicyStore(file), before, after, "2030-02-03T00:00:00.000Z");
    // One store instance for the app and the writes (a file store reads its file once); fresh instances check the file.
    const writer = new FileContextRepairPolicyStore(file);
    const app = createOmega({ agents: [f.support], memory: f.memory, contextVersions: f.contextVersions, contextRepairPolicies: writer });

    expect((await runRecord(app, f.contextVersions, { orgId: "org-a", userId: "u2" })).repairPolicy).toBeUndefined();
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a" })).repairPolicy).toBeUndefined();
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a", userId: "u1" })).repairPolicy).toMatchObject({ policyRecordId: policy.id });
    expect(policy.binding).toMatchObject({ orgId: "org-a", userId: "u1", contextRecordId: after.id, boundAt: after.capturedAt });
    // The binding survives the file: a later store reads it back.
    expect((await new FileContextRepairPolicyStore(file).get(policy.id))?.binding).toEqual(policy.binding);

    // The opt-in is governed: no approval, a non-admin role or no actor is refused and writes nothing.
    expect(optIn).toBeTypeOf("function");
    await expect(optIn!(writer, { policyRecordId: policy.id, actorId: "admin", actorRole: "org_admin", orgId: "org-a", approved: false })).rejects.toThrow(/explicit approval/);
    await expect(optIn!(writer, { policyRecordId: policy.id, actorId: "u1", actorRole: "member", orgId: "org-a", approved: true })).rejects.toThrow(/org admin/);
    await expect(optIn!(writer, { policyRecordId: policy.id, actorId: " ", actorRole: "org_admin", orgId: "org-a", approved: true })).rejects.toThrow(/org admin \(actorId/);
    expect((await new FileContextRepairPolicyStore(file).get(policy.id))?.crossUserOptIn).toBeUndefined();

    const { receipt } = await optIn!(writer, {
      policyRecordId: policy.id, actorId: "admin-a", actorRole: "org_admin", orgId: "org-a", approved: true,
      approvalId: "CHG-7", reason: "every agent of support uses the reviewed refund context", at: "2030-02-03T12:00:00.000Z"
    });
    expect(receipt).toMatchObject({
      allow: true, actorId: "admin-a", actorRole: "org_admin", at: "2030-02-03T12:00:00.000Z",
      policyRecordId: policy.id, policyId: policy.policyId, version: policy.version, orgId: "org-a", userId: "u1", approvalId: "CHG-7"
    });
    expect(String(receipt.id)).toMatch(/^ctxpolicyoptin_/);
    const stored = await new FileContextRepairPolicyStore(file).get(policy.id);
    expect(stored?.crossUserOptIn).toEqual(receipt);
    expect(stored?.status).toBe("promoted");

    const u2 = await runRecord(app, f.contextVersions, { orgId: "org-a", userId: "u2" });
    expect(u2.repairPolicy).toMatchObject({ policyRecordId: policy.id });

    // Withdrawn: only the bound user's runs again, and the withdrawal is its own receipt.
    const { receipt: withdrawn } = await optIn!(writer, { policyRecordId: policy.id, allow: false, actorId: "admin-a", actorRole: "org_admin", orgId: "org-a", approved: true });
    expect(withdrawn).toMatchObject({ allow: false, actorId: "admin-a" });
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a", userId: "u2" })).repairPolicy).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8")).contextRepairPolicies[0].binding).toMatchObject({ orgId: "org-a", userId: "u1" });
  });

  it("a stored policy with no binding is quarantined: it shapes nothing, and the run and the record name the re-promote command", async () => {
    const f = await fixture();
    const dir = mkdtempSync(join(tmpdir(), "omega-policy-legacy-"));
    const file = join(dir, "context-repair-policy-records.json");
    const before = await captureContext(f, [f.m1], {});
    const after = await captureContext(f, [f.m1, f.m2], {});
    const legacy = await promote(new FileContextRepairPolicyStore(file), before, after, "2030-02-04T00:00:00.000Z", { bind: false, policyId: "refunds" });
    // A record written before bindings existed: the same JSON with no binding key.
    const raw = JSON.parse(readFileSync(file, "utf8"));
    for (const record of raw.contextRepairPolicies) delete record.binding;
    writeFileSync(file, JSON.stringify(raw, null, 2));
    const stored = (await new FileContextRepairPolicyStore(file).get(legacy.id))!;
    expect(stored.status).toBe("promoted");
    expect(stored.binding).toBeUndefined();

    const trace = new InMemoryTraceSink();
    const app = createOmega({ agents: [f.support], memory: f.memory, contextVersions: f.contextVersions, contextRepairPolicies: new FileContextRepairPolicyStore(file), trace });
    const output = await app.run({ input: QUESTION });
    const [record] = await f.contextVersions.list({ runId: output.id });
    expect(record?.repairPolicy).toBeUndefined();
    expect(record?.version.refs.map((ref) => ref.id)).toEqual([f.m1.id]);
    const command = `omega context repair-policy-promote ${stored.applicationId} --status promoted --policy-id refunds`;
    const recalled = trace.events.find((event) => event.runId === output.id && event.kind === "memory.recalled");
    expect(recalled?.data["repairPolicyNotices"]).toEqual([expect.objectContaining({
      kind: "quarantined", reason: "unbound", policyRecordId: legacy.id, policyId: "refunds", version: 1, repromoteCommand: command
    })]);
    expect(JSON.stringify(recalled?.data["repairPolicyNotices"])).toContain(`Re-promote it: ${command}`);
    // The policy list shows the same notice.
    expect(formatContextRepairPolicyRecord(stored)).toContain(`is quarantined`);
    expect(formatContextRepairPolicyRecord(stored)).toContain(command);
    // The notice never guesses an org: the record is still unbound.
    expect((await new FileContextRepairPolicyStore(file).get(legacy.id))?.binding).toBeUndefined();
  });

  it("re-promoting a quarantined policy's application binds it, supersedes the quarantined record, and the run is shaped without a notice", async () => {
    const f = await fixture();
    const policies = new InMemoryContextRepairPolicyStore();
    const before = await captureContext(f, [f.m1], {});
    const after = await captureContext(f, [f.m1, f.m2], {});
    const legacy = await promote(policies, before, after, "2030-02-05T00:00:00.000Z", { bind: false, policyId: "refunds" });
    expect(legacy.binding).toBeUndefined();
    const bound = await promote(policies, before, after, "2030-02-05T00:00:00.000Z", { policyId: "refunds" });
    expect(bound.id).not.toBe(legacy.id);
    expect(bound.binding).toMatchObject({ orgId: null, contextRecordId: after.id });
    expect((await policies.get(legacy.id))?.status).toBe("superseded");
    const trace = new InMemoryTraceSink();
    const app = createOmega({ agents: [f.support], memory: f.memory, contextVersions: f.contextVersions, contextRepairPolicies: policies, trace });
    const record = await runRecord(app, f.contextVersions);
    expect(record.repairPolicy).toMatchObject({ policyRecordId: bound.id });
    expect(trace.events.find((event) => event.kind === "memory.recalled")?.data["repairPolicyNotices"]).toBeUndefined();
    // A policy bound to no org shapes no run of an org.
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a" })).repairPolicy).toBeUndefined();
  });

  it("versions and the one promoted version are kept per org: org B's promotion of the same policy id leaves org A's in force", async () => {
    const f = await fixture();
    const policies = new InMemoryContextRepairPolicyStore();
    const beforeA = await captureContext(f, [f.m1], { orgId: "org-a" });
    const afterA = await captureContext(f, [f.m1, f.m2], { orgId: "org-a" });
    const beforeB = await captureContext(f, [f.m1], { orgId: "org-b" });
    const afterB = await captureContext(f, [f.m1, f.m2], { orgId: "org-b" });
    const a = await promote(policies, beforeA, afterA, "2030-02-06T00:00:00.000Z", { policyId: "refunds" });
    const b = await promote(policies, beforeB, afterB, "2030-02-06T00:00:01.000Z", { policyId: "refunds" });
    expect(b.version).toBe(1);
    expect(b.previousVersionId).toBeUndefined();
    expect((await policies.get(a.id))?.status).toBe("promoted");
    const app = createOmega({ agents: [f.support], memory: f.memory, contextVersions: f.contextVersions, contextRepairPolicies: policies });
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a" })).repairPolicy).toMatchObject({ policyRecordId: a.id });
    expect((await runRecord(app, f.contextVersions, { orgId: "org-b" })).repairPolicy).toMatchObject({ policyRecordId: b.id });
  });

  it("a rollback rehearsal from one org's version to another org's is blocked", async () => {
    const f = await fixture();
    const policies = new InMemoryContextRepairPolicyStore();
    const a = await promote(policies, await captureContext(f, [f.m1], { orgId: "org-a" }), await captureContext(f, [f.m1, f.m2], { orgId: "org-a" }), "2030-02-08T00:00:00.000Z", { policyId: "refunds" });
    const b = await promote(policies, await captureContext(f, [f.m1], { orgId: "org-b" }), await captureContext(f, [f.m1, f.m2], { orgId: "org-b" }), "2030-02-08T00:00:01.000Z", { policyId: "refunds" });
    // A record that points at another org's version, as one saved before versions were kept per org did.
    const current = { ...b, previousVersionId: a.id } as ContextRepairPolicyRecord;
    const rehearsal = contexts.evaluateContextRepairPolicyRollbackRehearsal(current, a);
    expect(rehearsal.status).toBe("blocked");
    expect(rehearsal.checks.find((check) => check.id === "same_policy_id")?.status).toBe("failed");
    expect(contexts.applyContextRepairPolicyRollback(current, a, rehearsal, { execute: true, approved: true, approvedBy: "ops" }).status).toBe("blocked");
  });

  it("retireContextRepairPolicy is governed: it needs an actor, refuses a retired record, and leaves a receipt", async () => {
    const f = await fixture();
    const policies = new InMemoryContextRepairPolicyStore();
    const policy = await promote(policies, await captureContext(f, [f.m1], {}), await captureContext(f, [f.m1, f.m2], {}), "2030-02-09T00:00:00.000Z");
    const retire = (contexts as Record<string, unknown>)["retireContextRepairPolicy"] as
      | ((store: ContextRepairPolicyStore, input: Record<string, unknown>) => Promise<{ record: ContextRepairPolicyRecord; receipt: Record<string, unknown> }>)
      | undefined;
    expect(retire).toBeTypeOf("function");
    await expect(retire!(policies, { policyRecordId: policy.id, actorId: " " })).rejects.toThrow(/needs the actor/);
    expect((await policies.get(policy.id))?.status).toBe("promoted");
    const { record, receipt } = await retire!(policies, { policyRecordId: policy.id, actorId: "ops", reason: "superseded by search", at: "2030-02-09T01:00:00.000Z" });
    expect(receipt).toMatchObject({ policyRecordId: policy.id, version: 1, previousStatus: "promoted", actorId: "ops", reason: "superseded by search", at: "2030-02-09T01:00:00.000Z" });
    expect(record).toMatchObject({ status: "retired", reviewerId: "ops", metadata: { retireReceipt: receipt } });
    await expect(retire!(policies, { policyRecordId: policy.id, actorId: "ops" })).rejects.toThrow(/already retired/);
  });

  it("a binding that does not match its preferred context record is quarantined with reason binding_mismatch", async () => {
    const f = await fixture();
    const policies = new InMemoryContextRepairPolicyStore();
    const before = await captureContext(f, [f.m1], { orgId: "org-a" });
    const after = await captureContext(f, [f.m1, f.m2], { orgId: "org-a" });
    const policy = await promote(policies, before, after, "2030-02-07T00:00:00.000Z");
    // A record edited to claim org B for a context captured in org A.
    const forged = { ...policy, binding: { ...policy.binding!, orgId: "org-b" } } as ContextRepairPolicyRecord;
    const store = { list: async () => [forged] };
    const notices: unknown[] = [];
    const resolve = contexts.resolveContextRepairPolicy as unknown as (input: Record<string, unknown>) => Promise<unknown>;
    const resolved = await resolve({
      store, contextVersions: f.contextVersions, agentId: "support", orgId: "org-b", onNotice: (notice: unknown) => notices.push(notice)
    });
    expect(resolved).toBeUndefined();
    // Its notice goes only to runs of the org of the context it prefers (org A), not to the org its edited binding claims.
    expect(notices).toEqual([]);
    expect(await resolve({
      store, contextVersions: f.contextVersions, agentId: "support", orgId: "org-a", onNotice: (notice: unknown) => notices.push(notice)
    })).toBeUndefined();
    expect(notices).toEqual([expect.objectContaining({ reason: "binding_mismatch", policyRecordId: policy.id })]);
  });

  it("a cross-user opt-in admits other users only on the record it names: a receipt copied onto a later version admits no one else", async () => {
    const f = await fixture();
    const policies = new InMemoryContextRepairPolicyStore();
    const before = await captureContext(f, [f.m1], { orgId: "org-a", userId: "u1" });
    const after = await captureContext(f, [f.m1, f.m2], { orgId: "org-a", userId: "u1" });
    const v1 = await promote(policies, before, after, "2030-02-09T00:00:00.000Z", { policyId: "refunds-opt-in" });
    expect(optIn).toBeTypeOf("function");
    const { receipt } = await optIn!(policies, { policyRecordId: v1.id, actorId: "admin-a", actorRole: "org_admin", orgId: "org-a", approved: true });
    const app = createOmega({ agents: [f.support], memory: f.memory, contextVersions: f.contextVersions, contextRepairPolicies: policies });
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a", userId: "u2" })).repairPolicy).toMatchObject({ policyRecordId: v1.id });

    const v2 = await promote(policies, before, after, "2030-02-09T00:00:01.000Z", { policyId: "refunds-opt-in" });
    expect(v2).toMatchObject({ version: 2, previousVersionId: v1.id, binding: { orgId: "org-a", userId: "u1" } });
    // v1's receipt, copied onto v2 as it stands: it names v1, so v2 shapes only u1's runs.
    await policies.review(v2.id, { status: "promoted", reviewerId: "admin-a", crossUserOptIn: receipt as unknown as NonNullable<ContextRepairPolicyRecord["crossUserOptIn"]> });
    expect((await policies.get(v2.id))?.crossUserOptIn?.policyRecordId).toBe(v1.id);
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a", userId: "u2" })).repairPolicy).toBeUndefined();
    expect((await runRecord(app, f.contextVersions, { orgId: "org-a", userId: "u1" })).repairPolicy).toMatchObject({ policyRecordId: v2.id });
  });
});

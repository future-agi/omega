// Promoted context repair policies in a long-lived process (R1-core-runtime-b verify, HIGH-1 and HIGH-3).
// HIGH-1: the `omega context` repair commands save a retire, a rollback, a withdrawn cross-user opt-in or a new
// promotion from ANOTHER process, so an app (an `omega serve` worker, an `omega chat` session, `omega worker
// --watch`) that holds one FileContextRepairPolicyStore must apply it from its next run; each file store
// (policies, context records, repair applications) reads what another instance saved, and a holder's own write
// keeps it. A second store instance on the same file stands in for the other process.
// HIGH-3: a quarantined policy's notice is on the run's memory.recalled event even when another policy of the
// agent shapes the run.
// Deterministic: in-memory memory, temp-dir file stores, the echo model; no network.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import {
  FileContextRepairPolicyStore,
  FileContextVersionRegistry,
  FileContextVersionRepairPolicyApplicationStore,
  InMemoryContextRepairPolicyStore,
  InMemoryContextVersionRegistry,
  applyContextVersionRepairPolicy,
  compareContextVersionRepair,
  createContextVersionRepairOptimizationPlan,
  optInContextRepairPolicyAcrossUsers,
  planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan,
  retireContextRepairPolicy,
  type ContextRepairPolicyCreateInput,
  type ContextVersionRecord,
  type ContextVersionRepairPolicyApplication
} from "./contexts.js";
import { InMemoryMemoryStore, InMemoryTraceSink, buildContextPack, type MemoryRecord } from "./index.js";
import type { RuntimeContext } from "./types.js";

const QUESTION = "How long do refunds take?";

interface World {
  readonly memory: InMemoryMemoryStore;
  readonly contextVersions: InMemoryContextVersionRegistry;
  readonly support: ReturnType<typeof agent>;
  readonly m1: MemoryRecord;
  readonly m2: MemoryRecord;
}

let captures = 0;

async function world(): Promise<World> {
  const memory = new InMemoryMemoryStore();
  const contextVersions = new InMemoryContextVersionRegistry();
  const support = agent({ id: "support", name: "Support", instructions: "x", model: "echo", tools: [], memory: { enabled: true, scopes: ["agent"], topK: 1 } });
  const put = (content: string): Promise<MemoryRecord> =>
    memory.put({ scope: "agent", agentId: "support", kind: "semantic", content, tags: [], importance: 0.8 });
  const m1 = await put("Refunds take 5 days to arrive.");
  const m2 = await put("Escalate payouts above 500 USD to a manager.");
  return { memory, contextVersions, support, m1, m2 };
}

function capture(w: World, records: readonly MemoryRecord[], identity: { orgId?: string; userId?: string }): Promise<ContextVersionRecord> {
  captures += 1;
  const context: RuntimeContext = { runId: `run_live_${captures}`, traceId: "trace_live", agent: w.support.spec, sessionId: "session_live", ...identity };
  return w.contextVersions.capture({ pack: buildContextPack(records.map((record) => ({ record, score: 1 })), { query: QUESTION }), agent: w.support.spec, context, source: "manual" });
}

/** capture (top record, both records) -> repair-apply: the applied repair and the context it prefers. */
async function repairApplication(w: World, identity: { orgId?: string; userId?: string }, generatedAt: string): Promise<{ application: ContextVersionRepairPolicyApplication; after: ContextVersionRecord }> {
  const before = await capture(w, [w.m1], identity);
  const after = await capture(w, [w.m1, w.m2], identity);
  const comparison = compareContextVersionRepair(before, after, { maxOmitted: 0, minAddedRefs: 1, generatedAt });
  const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5, generatedAt });
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
    generatedAt,
    reviewedActionIds: plan.actions.filter((action) => action.status === "review_required").map((action) => action.id),
    completedActionIds: plan.actions.filter((action) => action.kind === "rehearse_repair").map((action) => action.id),
    rehearsalEvidenceRefs: [`rehearsal_${generatedAt}`]
  });
  const application = applyContextVersionRepairPolicy(rehearsal, { generatedAt, actorId: "ops", applicationEvidenceRefs: [`review_${generatedAt}`] });
  expect(application.applied).toBe(true);
  return { application, after };
}

/** The promotion's create input for a fresh repair, bound to the context it prefers unless `bind` is false. */
async function promotion(w: World, identity: { orgId?: string; userId?: string }, generatedAt: string, options: { readonly policyId?: string; readonly bind?: boolean } = {}): Promise<ContextRepairPolicyCreateInput> {
  const { application, after } = await repairApplication(w, identity, generatedAt);
  const planned = planContextRepairPolicyPromotion({
    application, status: "promoted", reviewerId: "ops",
    ...(options.policyId !== undefined ? { policyId: options.policyId } : {}),
    ...(options.bind === false ? {} : { capture: after })
  });
  expect(planned.ready).toBe(true);
  return planned.createInput!;
}

/** The policy record that shaped a run of `app`, or null. */
async function shapedBy(app: ReturnType<typeof createOmega>, w: World, identity: { orgId?: string; userId?: string } = {}): Promise<string | null> {
  const output = await app.run({ input: QUESTION, ...identity });
  const [record] = await w.contextVersions.list({ runId: output.id });
  expect(record).toBeDefined();
  return record!.repairPolicy?.policyRecordId ?? null;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Waits out a file store's 2 s window for a just-changed file, so the app's first read keeps the file's
 * signature and only a change another instance saves makes it read the file again. Without the wait a holder
 * that kept its first read would still pass, as a just-changed file is read on every call.
 */
const pastRacyWindow = () => pause(2_100);

describe("a long-lived holder of a file policy store applies what another process saved", () => {
  it("a withdrawn cross-user opt-in and a retire reach the app's next run; a fresh app agrees", async () => {
    const w = await world();
    const file = join(mkdtempSync(join(tmpdir(), "omega-live-policies-")), "policies.json");
    const policy = await new FileContextRepairPolicyStore(file).save(await promotion(w, { orgId: "org-a", userId: "u1" }, "2030-01-01T00:00:00.000Z"));
    await optInContextRepairPolicyAcrossUsers(new FileContextRepairPolicyStore(file), { policyRecordId: policy.id, actorId: "admin", actorRole: "org_admin", orgId: "org-a", approved: true });
    const app = createOmega({ agents: [w.support], memory: w.memory, contextVersions: w.contextVersions, contextRepairPolicies: new FileContextRepairPolicyStore(file) });
    await pastRacyWindow();
    expect(await shapedBy(app, w, { orgId: "org-a", userId: "u2" })).toBe(policy.id);

    await optInContextRepairPolicyAcrossUsers(new FileContextRepairPolicyStore(file), { policyRecordId: policy.id, allow: false, actorId: "admin", actorRole: "org_admin", orgId: "org-a", approved: true });
    expect(await shapedBy(app, w, { orgId: "org-a", userId: "u2" })).toBeNull();
    expect(await shapedBy(app, w, { orgId: "org-a", userId: "u1" })).toBe(policy.id);

    await retireContextRepairPolicy(new FileContextRepairPolicyStore(file), { policyRecordId: policy.id, actorId: "ops" });
    expect(await shapedBy(app, w, { orgId: "org-a", userId: "u1" })).toBeNull();
    const fresh = createOmega({ agents: [w.support], memory: w.memory, contextVersions: w.contextVersions, contextRepairPolicies: new FileContextRepairPolicyStore(file) });
    expect(await shapedBy(fresh, w, { orgId: "org-a", userId: "u1" })).toBeNull();
  });

  it("a promotion saved after the app's first run applies to its next run, and a rollback-style re-promotion too", async () => {
    const w = await world();
    const file = join(mkdtempSync(join(tmpdir(), "omega-live-policies-")), "policies.json");
    const seed = await new FileContextRepairPolicyStore(file).save(await promotion(w, {}, "2030-01-02T00:00:00.000Z", { policyId: "seed" }));
    const app = createOmega({ agents: [w.support], memory: w.memory, contextVersions: w.contextVersions, contextRepairPolicies: new FileContextRepairPolicyStore(file) });
    await pastRacyWindow();
    expect(await shapedBy(app, w)).toBe(seed.id);

    await retireContextRepairPolicy(new FileContextRepairPolicyStore(file), { policyRecordId: seed.id, actorId: "ops" });
    await pause(5);
    const late = await new FileContextRepairPolicyStore(file).save(await promotion(w, {}, "2030-01-03T00:00:00.000Z", { policyId: "late" }));
    expect(await shapedBy(app, w)).toBe(late.id);

    // Another process promotes the retired record again (what a rollback's restore writes).
    await pause(5);
    await new FileContextRepairPolicyStore(file).promote(seed.id, { reviewerId: "ops" });
    expect(await shapedBy(app, w)).toBe(seed.id);
  });
});

describe("file stores read what another instance saved, and a holder's write keeps it", () => {
  it("FileContextRepairPolicyStore", async () => {
    const w = await world();
    const file = join(mkdtempSync(join(tmpdir(), "omega-live-stores-")), "policies.json");
    const holder = new FileContextRepairPolicyStore(file);
    expect(await holder.list()).toEqual([]);
    const other = await new FileContextRepairPolicyStore(file).save(await promotion(w, {}, "2030-02-01T00:00:00.000Z", { policyId: "other" }));
    expect((await holder.list()).map((record) => record.id)).toEqual([other.id]);
    expect((await holder.get(other.id))?.status).toBe("promoted");
    // The holder's own write keeps the other instance's record.
    const mine = await holder.save(await promotion(w, { orgId: "org-m" }, "2030-02-02T00:00:00.000Z", { policyId: "mine" }));
    const onDisk = (JSON.parse(readFileSync(file, "utf8")).contextRepairPolicies as Array<{ id: string }>).map((record) => record.id).sort();
    expect(onDisk).toEqual([other.id, mine.id].sort());
    // A status the other instance changes is the holder's next read.
    await new FileContextRepairPolicyStore(file).retire(other.id, { reviewerId: "ops" });
    expect((await holder.get(other.id))?.status).toBe("retired");
  });

  it("FileContextVersionRegistry", async () => {
    const w = await world();
    const file = join(mkdtempSync(join(tmpdir(), "omega-live-stores-")), "contexts.json");
    const holder = new FileContextVersionRegistry(file);
    expect(await holder.list()).toEqual([]);
    const pack = (records: readonly MemoryRecord[]) => buildContextPack(records.map((record) => ({ record, score: 1 })), { query: QUESTION });
    const theirs = await new FileContextVersionRegistry(file).capture({ pack: pack([w.m1]), agent: w.support.spec, source: "manual", label: "theirs" });
    expect((await holder.get(theirs.id))?.id).toBe(theirs.id);
    const mine = await holder.capture({ pack: pack([w.m1, w.m2]), agent: w.support.spec, source: "manual", label: "mine" });
    const onDisk = (JSON.parse(readFileSync(file, "utf8")).contextVersions as Array<{ id: string }>).map((record) => record.id).sort();
    expect(onDisk).toEqual([theirs.id, mine.id].sort());
    expect((await new FileContextVersionRegistry(file).list()).map((record) => record.id).sort()).toEqual([theirs.id, mine.id].sort());
  });

  it("FileContextVersionRepairPolicyApplicationStore", async () => {
    const w = await world();
    const file = join(mkdtempSync(join(tmpdir(), "omega-live-stores-")), "applications.json");
    const holder = new FileContextVersionRepairPolicyApplicationStore(file);
    expect(await holder.list()).toEqual([]);
    const application = async (generatedAt: string) => (await repairApplication(w, {}, generatedAt)).application;
    const theirs = await new FileContextVersionRepairPolicyApplicationStore(file).save(await application("2030-03-01T00:00:00.000Z"));
    expect((await holder.get(theirs.id))?.id).toBe(theirs.id);
    const mine = await holder.save(await application("2030-03-02T00:00:00.000Z"));
    const onDisk = (JSON.parse(readFileSync(file, "utf8")).contextRepairPolicyApplications as Array<{ id: string }>).map((record) => record.id).sort();
    expect(onDisk).toEqual([theirs.id, mine.id].sort());
  });
});

describe("a quarantined policy is noticed on every run of its agent in the org of the context it prefers (here no org)", () => {
  it("also when a newer bound policy of the same agent shapes the run", async () => {
    const w = await world();
    const store = new InMemoryContextRepairPolicyStore();
    const legacy = await store.save(await promotion(w, {}, "2030-04-01T00:00:00.000Z", { policyId: "legacy", bind: false }));
    expect(legacy.binding).toBeUndefined();
    await pause(5);
    const fresh = await store.save(await promotion(w, {}, "2030-04-02T00:00:00.000Z", { policyId: "fresh" }));
    const trace = new InMemoryTraceSink();
    const app = createOmega({ agents: [w.support], memory: w.memory, contextVersions: w.contextVersions, contextRepairPolicies: store, trace });
    const output = await app.run({ input: QUESTION });
    const [record] = await w.contextVersions.list({ runId: output.id });
    expect(record?.repairPolicy?.policyRecordId).toBe(fresh.id);
    const recalled = trace.events.find((event) => event.runId === output.id && event.kind === "memory.recalled");
    expect(recalled?.data["mode"]).toBe("repair_policy");
    const notices = recalled?.data["repairPolicyNotices"] as Array<Record<string, unknown>> | undefined;
    expect(notices?.map((notice) => notice["policyRecordId"])).toEqual([legacy.id]);
    expect(notices?.[0]).toMatchObject({ kind: "quarantined", reason: "unbound", policyId: "legacy" });
  });

  it("and when the quarantined policy is the newer one", async () => {
    const w = await world();
    const store = new InMemoryContextRepairPolicyStore();
    const bound = await store.save(await promotion(w, {}, "2030-05-01T00:00:00.000Z", { policyId: "bound" }));
    await pause(5);
    const legacy = await store.save(await promotion(w, {}, "2030-05-02T00:00:00.000Z", { policyId: "legacy", bind: false }));
    const trace = new InMemoryTraceSink();
    const app = createOmega({ agents: [w.support], memory: w.memory, contextVersions: w.contextVersions, contextRepairPolicies: store, trace });
    const output = await app.run({ input: QUESTION });
    const [record] = await w.contextVersions.list({ runId: output.id });
    expect(record?.repairPolicy?.policyRecordId).toBe(bound.id);
    const recalled = trace.events.find((event) => event.runId === output.id && event.kind === "memory.recalled");
    expect((recalled?.data["repairPolicyNotices"] as Array<Record<string, unknown>> | undefined)?.map((notice) => notice["policyRecordId"])).toEqual([legacy.id]);
  });
});

// Consolidation safety: an apply refuses a connector with no compare-and-swap on the store state, and a receipt an
// earlier version saved (no orgId on the record it adds) never writes a record with no organization.
import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply,
  type MemoryConsolidationReceipt,
  type MemoryConnector
} from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const POLICY = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 } as const;

async function setup(orgId?: string) {
  const store = new InMemoryMemoryStore({ embedder: null });
  await store.put({ scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", orgId: "acme", content: "Acme invoices close on the 25th.", tags: [], importance: 0.5 });
  const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
  const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags], ...(orgId === undefined ? {} : { orgId }) }, REVIEW);
  const receipt = createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((action) => action.id) });
  return { store, bundle, receipt, rehearsal };
}
const run = (store: MemoryConnector, parts: Awaited<ReturnType<typeof setup>>, extra: object = {}, receipt: MemoryConsolidationReceipt = parts.receipt) =>
  applyMemoryConsolidationReceipt({ memory: store, sourceBundle: parts.bundle, receipt, rehearsal: parts.rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", allowSourceSnapshotDrift: true, ...extra });

/** A connector as written before `expectedStateFingerprint`: it replaces the store and checks nothing. */
function unfenced(store: InMemoryMemoryStore): InMemoryMemoryStore {
  const restore = store.restoreSnapshot.bind(store);
  Object.defineProperty(store, "restoreChecksExpectedState", { value: false });
  store.restoreSnapshot = async (bundle, options = {}) => { const { expectedStateFingerprint: _ignored, ...rest } = options; return await restore(bundle, rest); };
  return store;
}

describe("a consolidation apply needs a compare-and-swap", () => {
  it("is refused through a connector that does not declare one, with a code, and writes nothing", async () => {
    const parts = await setup("acme");
    const store = unfenced(parts.store);
    const before = (await store.list()).length;
    await expect(run(store, parts)).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
    expect((await store.list()).length).toBe(before);
  });
  it("control: a built-in store applies, and allowUnfencedRestore lets a bare connector through", async () => {
    const built = await setup("acme");
    expect((await run(built.store, built)).applied).toBe(true);
    const bare = await setup("acme");
    expect((await run(unfenced(bare.store), bare, { allowUnfencedRestore: true })).applied).toBe(true);
  });
});

describe("a receipt saved by an earlier version names no organization", () => {
  const stripOrg = (receipt: MemoryConsolidationReceipt): MemoryConsolidationReceipt => ({
    ...receipt,
    actions: receipt.actions.map((action) => {
      const mutation = action.proposedMutation;
      if (mutation?.kind !== "add_record") return action;
      const { orgId: _org, ...record } = mutation.record;
      return { ...action, proposedMutation: { ...mutation, record } };
    })
  });
  it("is blocked, writing nothing, when no organization is given and the store's records name organizations", async () => {
    const parts = await setup("acme");
    const old = stripOrg(parts.receipt);
    const result = await run(parts.store, parts, {}, old);
    expect(result.applied).toBe(false);
    expect(result.checks.filter((c) => c.status !== "passed").map((c) => c.name)).toContain("receipt_records_name_org");
    expect((await parts.store.list()).filter((record) => record.content === POLICY.content)).toEqual([]);
  });
  it("takes the organization of the identity the apply names, and writes the record under it", async () => {
    const parts = await setup("acme");
    const result = await run(parts.store, parts, { identity: { orgId: "acme" } }, stripOrg(parts.receipt));
    expect(result.applied).toBe(true);
    expect((await parts.store.list()).filter((record) => record.content === POLICY.content).map((record) => record.orgId)).toEqual(["acme"]);
  });
  it("control: a receipt that names its organization applies as before, and a store with no organizations is untouched", async () => {
    const named = await setup("acme");
    expect((await run(named.store, named)).applied).toBe(true);
    const plain = new InMemoryMemoryStore({ embedder: null });
    await plain.put({ scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Plain note.", tags: [], importance: 0.5 });
    const bundle = await plain.exportSnapshot({ label: "plain", includeOperations: true });
    const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
    const receipt = createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true });
    const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
    const result = await applyMemoryConsolidationReceipt({ memory: plain, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op" });
    expect(result.applied).toBe(true);
  });
});

describe("a receipt record that names no organization lands only where the store is single-org and names none", () => {
  const stripOrg = (receipt: MemoryConsolidationReceipt): MemoryConsolidationReceipt => ({
    ...receipt,
    actions: receipt.actions.map((action) => {
      const mutation = action.proposedMutation;
      if (mutation?.kind !== "add_record") return action;
      const { orgId: _org, ...record } = mutation.record;
      return { ...action, proposedMutation: { ...mutation, record } };
    })
  });
  const NOTE = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Plain note.", tags: [], importance: 0.5 } as const;
  /** Parts for an apply to `store`, whose bundle was exported from `store` itself; the receipt names no organization. */
  async function partsFor(store: InMemoryMemoryStore) {
    const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
    const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
    const receipt = stripOrg(createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true }));
    const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
    return { store, bundle, receipt, rehearsal };
  }
  const failed = (result: Awaited<ReturnType<typeof run>>) => result.checks.filter((c) => c.status !== "passed").map((c) => c.name);
  const policyRecords = async (store: MemoryConnector) => (await store.list(undefined, { allTenants: true })).filter((record) => record.content === POLICY.content);

  it("(a) an empty multi-tenant store blocks a receipt record with no orgId and no identity, and stamps it with identity.orgId", async () => {
    const blocked = await partsFor(new InMemoryMemoryStore({ embedder: null, tenancy: "multi-tenant" }));
    const result = await run(blocked.store, blocked, {}, blocked.receipt);
    expect(result.applied).toBe(false);
    expect(failed(result)).toContain("receipt_records_name_org");
    expect(await policyRecords(blocked.store)).toEqual([]);
    const stamped = await partsFor(new InMemoryMemoryStore({ embedder: null, tenancy: "multi-tenant" }));
    const landed = await run(stamped.store, stamped, { identity: { orgId: "acme" } }, stamped.receipt);
    expect(landed.applied).toBe(true);
    expect((await policyRecords(stamped.store)).map((record) => record.orgId)).toEqual(["acme"]);
  });
  it("(b) a multi-tenant store holding only records with no orgId blocks a receipt record with no orgId and no identity", async () => {
    const plain = new InMemoryMemoryStore({ embedder: null });
    await plain.put({ ...NOTE, tags: [] });
    const multi = new InMemoryMemoryStore({ embedder: null, tenancy: "multi-tenant" });
    await multi.restoreSnapshot(await plain.exportSnapshot({ label: "plain", includeOperations: true }));
    expect((await multi.list(undefined, { allTenants: true })).length).toBe(1);
    const parts = await partsFor(multi);
    const result = await run(parts.store, parts, {}, parts.receipt);
    expect(result.applied).toBe(false);
    expect(failed(result)).toContain("receipt_records_name_org");
    expect(await policyRecords(multi)).toEqual([]);
  });
  it("(c) a connector with no own tenancy field blocks a receipt record with no orgId and no identity", async () => {
    const inner = new InMemoryMemoryStore({ embedder: null });
    await inner.put({ ...NOTE, tags: [] });
    const parts = await partsFor(inner);
    const silent = new Proxy(inner, {
      get: (target, key) => { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; },
      has: (target, key) => key !== "tenancy" && Reflect.has(target, key),
      getOwnPropertyDescriptor: (target, key) => key === "tenancy" ? undefined : Reflect.getOwnPropertyDescriptor(target, key)
    }) as unknown as MemoryConnector;
    expect(Object.prototype.hasOwnProperty.call(silent, "tenancy")).toBe(false);
    const result = await run(silent, parts, {}, parts.receipt);
    expect(result.applied).toBe(false);
    expect(failed(result)).toContain("receipt_records_name_org");
    expect(await policyRecords(inner)).toEqual([]);
  });
  it("(d) control: a single-org store whose records name no organization lands the record unchanged without identity", async () => {
    const single = new InMemoryMemoryStore({ embedder: null });
    await single.put({ ...NOTE, tags: [] });
    const parts = await partsFor(single);
    const result = await run(single, parts, {}, parts.receipt);
    expect(result.applied).toBe(true);
    expect((await policyRecords(single)).map((record) => record.orgId)).toEqual([undefined]);
  });
});

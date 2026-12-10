// Own-data reads of the fence and organization inputs hold against a polluted Object.prototype and against an accessor
// on the caller's options, and the receipt_records_name_org message names one rule for any record with no orgId.
import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo,
  type MemoryConnector,
  type MemoryConsolidationReceipt
} from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const POLICY = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 } as const;
const HELD = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Held note.", tags: [], importance: 0.5 } as const;

/** Parts for an apply whose receipt adds a record with no orgId. */
async function partsFor(store: InMemoryMemoryStore) {
  const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
  const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
  const planned = createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true });
  const receipt: MemoryConsolidationReceipt = {
    ...planned,
    actions: planned.actions.map((action) => {
      const mutation = action.proposedMutation;
      if (mutation?.kind !== "add_record") return action;
      const { orgId: _org, ...record } = mutation.record;
      return { ...action, proposedMutation: { ...mutation, record } };
    })
  };
  const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
  return { store, bundle, receipt, rehearsal };
}
type Parts = Awaited<ReturnType<typeof partsFor>>;
const base = (store: MemoryConnector, parts: Parts) =>
  ({ memory: store, sourceBundle: parts.bundle, receipt: parts.receipt, rehearsal: parts.rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", allowSourceSnapshotDrift: true }) as const;
const run = (store: MemoryConnector, parts: Parts, extra: object = {}) => applyMemoryConsolidationReceipt({ ...base(store, parts), ...extra });
const failed = (result: { checks: readonly { name: string; status: string }[] }) => result.checks.filter((c) => c.status !== "passed").map((c) => c.name);
const policyRecords = async (store: MemoryConnector) => (await store.list(undefined, { allTenants: true })).filter((record) => record.content === POLICY.content);

/** Runs `body` with `Object.prototype[key]` set, and restores it. */
async function polluted<T>(key: string, value: unknown, body: () => Promise<T>): Promise<T> {
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
  try {
    return await body();
  } finally {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
}

/** Counts reads through a connector; `describe` overrides a property descriptor the connector reports. */
function counted(inner: InMemoryMemoryStore, describe: (key: string) => PropertyDescriptor | undefined | "pass" = () => "pass") {
  const reads: Record<string, number> = { list: 0, listBlocks: 0, listLinks: 0, listOperations: 0 };
  const proxy = new Proxy(inner, {
    get: (target, key) => {
      const value = Reflect.get(target, key, target);
      if (typeof key === "string" && key in reads && typeof value === "function") return (...args: unknown[]) => { reads[key]!++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
      return typeof value === "function" ? value.bind(target) : value;
    },
    getOwnPropertyDescriptor: (target, key) => {
      const answer = typeof key === "string" ? describe(key) : "pass";
      return answer === "pass" ? Reflect.getOwnPropertyDescriptor(target, key) : answer;
    }
  }) as unknown as MemoryConnector;
  return { proxy, reads, total: () => Object.values(reads).reduce((a, b) => a + b, 0) };
}

/** A connector as written before `expectedStateFingerprint`: it replaces the store and checks nothing. */
function unfenced(store: InMemoryMemoryStore): InMemoryMemoryStore {
  const restore = store.restoreSnapshot.bind(store);
  Object.defineProperty(store, "restoreChecksExpectedState", { value: false, configurable: true });
  store.restoreSnapshot = async (bundle, options = {}) => { const { expectedStateFingerprint: _ignored, ...rest } = options; return await restore(bundle, rest); };
  return store;
}

describe("a polluted Object.prototype.value does not answer for an own accessor", () => {
  it("an own-accessor identity.orgId names no organization, the apply is blocked, and the getter is not called", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store);
    let calls = 0;
    const identity = { get orgId() { calls++; return "acme"; } };
    const result = await polluted("value", "victim-org", () => run(store, parts, { identity }));
    expect(result.applied).toBe(false);
    expect(failed(result)).toContain("receipt_records_name_org");
    expect(await policyRecords(store)).toEqual([]);
    expect(calls).toBe(0);
  });
  it("an own-accessor tenancy reads as no tenancy, so an empty multi-tenant store blocks a record with no orgId", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, tenancy: "multi-tenant" });
    const parts = await partsFor(store);
    Object.defineProperty(store, "tenancy", { configurable: true, enumerable: true, get: () => "multi-tenant" });
    expect(Object.getOwnPropertyDescriptor(store, "tenancy")).toHaveProperty("get");
    const result = await polluted("value", "single-org", () => run(store, parts));
    expect(result.applied).toBe(false);
    expect(failed(result)).toContain("receipt_records_name_org");
    expect(await policyRecords(store)).toEqual([]);
  });
  it("a getOwnPropertyDescriptor function on Object.prototype does not report a Proxy connector as fenced", async () => {
    const store = unfenced(new InMemoryMemoryStore({ embedder: null }));
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store);
    const holder = new Proxy(store, { get: (target, key) => { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; } }) as unknown as MemoryConnector;
    const lie = (_target: object, key: PropertyKey) => ({ value: key === "restoreChecksExpectedState" ? true : undefined, configurable: true, enumerable: true, writable: true });
    await polluted("getOwnPropertyDescriptor", lie, async () => {
      await expect(run(holder, parts, { identity: { orgId: "acme" } })).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
    });
    expect(await policyRecords(store)).toEqual([]);
  });
  it("control: with a clean prototype an own-data identity.orgId and an own-data single-org tenancy are read", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store);
    const result = await run(store, parts, { identity: { orgId: "acme" } });
    expect(result.applied).toBe(true);
    expect((await policyRecords(store)).map((record) => record.orgId)).toEqual(["acme"]);
  });
});

describe("an allowUnfencedRestore the caller's options hold as an accessor cannot lift the fence", () => {
  it("apply through an unfenced connector throws, the getter is not called and the connector is not read", async () => {
    const inner = unfenced(new InMemoryMemoryStore({ embedder: null }));
    await inner.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(inner);
    const c = counted(inner);
    let calls = 0;
    const options = { ...base(c.proxy, parts), identity: { orgId: "acme" }, get allowUnfencedRestore() { calls++; return true; } };
    await expect(applyMemoryConsolidationReceipt(options)).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
    expect(calls).toBe(0);
    expect(c.total()).toBe(0);
    expect(await policyRecords(inner)).toEqual([]);
  });
  it("an own non-enumerable data true is honoured, as the contract says", async () => {
    const inner = unfenced(new InMemoryMemoryStore({ embedder: null }));
    await inner.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(inner);
    const options = { ...base(inner, parts), identity: { orgId: "acme" } };
    Object.defineProperty(options, "allowUnfencedRestore", { value: true });
    const result = await applyMemoryConsolidationReceipt(options);
    expect(result.applied).toBe(true);
  });
  it("rollback through an unfenced connector throws, the getter is not called and the connector is not read", async () => {
    const inner = new InMemoryMemoryStore({ embedder: null });
    await inner.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(inner);
    const applied = await run(inner, parts, { identity: { orgId: "acme" }, includeCandidateBundle: true });
    expect(applied.applied).toBe(true);
    const undoRehearsal = rehearseMemoryConsolidationUndo(parts.receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["u"], releaseEvidenceRefs: ["rel"], applyResult: applied } as never);
    const c = counted(inner, (key) => key === "restoreChecksExpectedState" ? undefined : "pass");
    let calls = 0;
    const options = {
      memory: c.proxy, receipt: parts.receipt, rollbackBundle: parts.bundle, applyResult: applied, undoRehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", approvedBy: "op",
      approvalEvidenceRefs: ["a"], releaseEvidenceRefs: ["rel"], rollbackEvidenceRefs: ["rb"], allowCurrentStateDrift: true,
      get allowUnfencedRestore() { calls++; return true; }
    };
    await expect(applyMemoryConsolidationRollback(options as never)).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
    expect(calls).toBe(0);
    expect(c.total()).toBe(0);
  });
});

describe("receipt_records_name_org names one rule for any record with no orgId", () => {
  it("its message does not describe the record as a receipt an earlier version saved", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store);
    const result = await run(store, parts, {});
    const check = result.checks.find((c) => c.name === "receipt_records_name_org");
    expect(check).toBeDefined();
    expect(check!.message).not.toContain("earlier version");
    expect(check!.message).toContain("with no orgId");
    expect(check!.message).toContain("identity: { orgId }");
  });
});

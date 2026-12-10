// Connector and option fields are read as own data properties only.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, applyMemoryConsolidationReceipt, createMemoryConsolidationPlanForRecordWrite, createMemoryConsolidationReceipt, rehearseMemoryConsolidationApply, type MemoryConnector, type MemoryConsolidationReceipt } from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const POLICY = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 } as const;
const HELD = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Held note.", tags: [], importance: 0.5 } as const;

type Parts = Awaited<ReturnType<typeof partsFor>>;

/** Parts for an apply whose receipt adds a record with the held record's id and no orgId (a legacy receipt). */
async function partsFor(store: InMemoryMemoryStore, replaceHeld: boolean) {
  const held = (await store.list(undefined, { allTenants: true }))[0]!;
  const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
  const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
  const planned = createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true });
  const receipt: MemoryConsolidationReceipt = {
    ...planned,
    actions: planned.actions.map((action) => {
      const mutation = action.proposedMutation;
      if (mutation?.kind !== "add_record") return action;
      const { orgId: _org, ...record } = mutation.record;
      return { ...action, proposedMutation: { ...mutation, record: replaceHeld ? { ...record, id: held.id } : record } };
    })
  };
  const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
  return { store, bundle, receipt, rehearsal, heldId: held.id };
}
const run = (store: MemoryConnector, parts: Parts, extra: object = {}) =>
  applyMemoryConsolidationReceipt({ memory: store, sourceBundle: parts.bundle, receipt: parts.receipt, rehearsal: parts.rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", allowSourceSnapshotDrift: true, ...extra });
const failed = (result: { checks: readonly { name: string; status: string }[] }) => result.checks.filter((c) => c.status !== "passed").map((c) => c.name);

/** Counts reads through a connector; every method else passes through. */
function counted(inner: InMemoryMemoryStore, hide: (key: string) => boolean = () => false) {
  const reads: Record<string, number> = { list: 0, listBlocks: 0, listLinks: 0, listOperations: 0 };
  const proxy = new Proxy(inner, {
    get: (target, key) => {
      const value = Reflect.get(target, key, target);
      if (typeof key === "string" && key in reads && typeof value === "function") return (...args: unknown[]) => { reads[key]!++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
      return typeof value === "function" ? value.bind(target) : value;
    },
    getOwnPropertyDescriptor: (target, key) => typeof key === "string" && hide(key) ? undefined : Reflect.getOwnPropertyDescriptor(target, key)
  }) as unknown as MemoryConnector;
  return { proxy, reads, total: () => Object.values(reads).reduce((a, b) => a + b, 0) };
}
const undeclared = (key: string) => key === "restoreChecksExpectedState";


describe("connector and option fields are read as own data properties", () => {
  const fresh = async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    return { store, parts: await partsFor(store, false) };
  };
  it("a connector that inherits restoreChecksExpectedState is refused", async () => {
    const { store, parts } = await fresh();
    const child = Object.create(store) as MemoryConnector;
    expect(Object.hasOwn(child, "restoreChecksExpectedState")).toBe(false);
    await expect(run(child, parts, { identity: { orgId: "acme" } })).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
  });
  it("a restoreChecksExpectedState getter is refused and not called", async () => {
    const { store, parts } = await fresh();
    let calls = 0;
    const holder = new Proxy(store, {
      get: (target, key) => { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; },
      getOwnPropertyDescriptor: (target, key) => key === "restoreChecksExpectedState"
        ? { configurable: true, enumerable: true, get: () => { calls++; return true; } }
        : Reflect.getOwnPropertyDescriptor(target, key)
    }) as unknown as MemoryConnector;
    await expect(run(holder, parts, { identity: { orgId: "acme" } })).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
    expect(calls).toBe(0);
  });
  it("an identity orgId getter names no organization and is not called", async () => {
    const { store, parts } = await fresh();
    let calls = 0;
    const identity = { get orgId() { calls++; return "acme"; } };
    const result = await run(store, parts, { identity });
    expect(result.applied).toBe(false);
    expect(failed(result)).toContain("receipt_records_name_org");
    expect(calls).toBe(0);
  });
  it("an inherited allowUnfencedRestore does not lift the refusal", async () => {
    const { store, parts } = await fresh();
    const c = counted(store, undeclared);
    const options = Object.assign(Object.create({ allowUnfencedRestore: true }) as object, {
      memory: c.proxy, sourceBundle: parts.bundle, receipt: parts.receipt, rehearsal: parts.rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op",
      allowSourceSnapshotDrift: true, identity: { orgId: "acme" }
    });
    expect(Object.hasOwn(options, "allowUnfencedRestore")).toBe(false);
    await expect(applyMemoryConsolidationReceipt(options as never)).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
    expect(c.total()).toBe(0);
  });
  it("an inherited tenancy counts as absent, so a record with no orgId is blocked", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [] });
    const parts = await partsFor(store, false);
    const base = new Proxy(store, { get: (target, key) => { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; } });
    const holder = Object.create(base) as MemoryConnector;
    Object.defineProperty(holder, "restoreChecksExpectedState", { value: true });
    expect(Object.hasOwn(holder, "tenancy")).toBe(false);
    expect((holder as { tenancy?: string }).tenancy).toBe("single-org");
    const result = await run(holder, parts, {});
    expect(result.applied).toBe(false);
    expect(failed(result)).toContain("receipt_records_name_org");
  });
  it("control: the built-in stores declare both as own data properties", () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    expect(Object.getOwnPropertyDescriptor(store, "restoreChecksExpectedState")).toMatchObject({ value: true });
    expect(Object.getOwnPropertyDescriptor(store, "tenancy")).toHaveProperty("value");
  });
});

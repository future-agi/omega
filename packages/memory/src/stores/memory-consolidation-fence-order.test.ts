// Fencing is decided before any connector read, in every mode, for apply and rollback.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, applyMemoryConsolidationReceipt, applyMemoryConsolidationRollback, createMemoryConsolidationPlanForRecordWrite, createMemoryConsolidationReceipt, rehearseMemoryConsolidationApply, rehearseMemoryConsolidationUndo, type MemoryConnector, type MemoryConsolidationReceipt } from "./memory.js";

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


describe("fencing is decided first, in every mode", () => {
  it("apply dry_run through an undeclared connector is blocked by restore_fenced and reads nothing", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store, false);
    const c = counted(store, undeclared);
    const result = await run(c.proxy, parts, { identity: { orgId: "acme" }, mode: "dry_run" });
    expect(result.status).toBe("blocked");
    expect(failed(result)).toEqual(["restore_fenced"]);
    expect(c.total()).toBe(0);
  });
  it("apply through an undeclared connector throws MemorySnapshotRestoreUnfencedError and reads nothing", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store, false);
    const c = counted(store, undeclared);
    await expect(run(c.proxy, parts, { identity: { orgId: "acme" } })).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
    expect(c.total()).toBe(0);
  });
  it("an apply blocked for another reason still throws the unfenced error", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store, false);
    const c = counted(store, undeclared);
    await expect(run(c.proxy, parts, {})).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
  });
  it("control: allowUnfencedRestore true runs in both modes", async () => {
    for (const mode of ["dry_run", "apply"] as const) {
      const store = new InMemoryMemoryStore({ embedder: null });
      Object.defineProperty(store, "restoreChecksExpectedState", { value: false });
      const restore = store.restoreSnapshot.bind(store);
      store.restoreSnapshot = async (bundle, options = {}) => { const { expectedStateFingerprint: _i, ...rest } = options; return await restore(bundle, rest); };
      await store.put({ ...HELD, tags: [], orgId: "acme" });
      const parts = await partsFor(store, false);
      const result = await run(store, parts, { identity: { orgId: "acme" }, mode, allowUnfencedRestore: true });
      expect(result.status).toBe(mode === "apply" ? "applied" : "ready");
    }
  });
});

async function rollbackParts() {
  const store = new InMemoryMemoryStore({ embedder: null });
  await store.put({ ...HELD, tags: [], orgId: "acme" });
  const parts = await partsFor(store, false);
  const applied = await run(store, parts, { identity: { orgId: "acme" }, includeCandidateBundle: true });
  expect(applied.applied).toBe(true);
  const undoRehearsal = rehearseMemoryConsolidationUndo(parts.receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["u"], releaseEvidenceRefs: ["rel"], applyResult: applied } as never);
  return { store, parts, applied, undoRehearsal };
}
const rollback = (store: MemoryConnector, ctx: Awaited<ReturnType<typeof rollbackParts>>, extra: object = {}) =>
  applyMemoryConsolidationRollback({
    memory: store, receipt: ctx.parts.receipt, rollbackBundle: ctx.parts.bundle, applyResult: ctx.applied, undoRehearsal: ctx.undoRehearsal,
    mode: "dry_run", now: NOW, actorId: "op", reviewerId: "op", approvedBy: "op", approvalEvidenceRefs: ["a"], releaseEvidenceRefs: ["rel"], rollbackEvidenceRefs: ["rb"], allowCurrentStateDrift: true, ...extra
  } as never);

describe("rollback decides fencing first too", () => {
  it("dry_run through an undeclared connector is blocked by restore_fenced and reads nothing", async () => {
    const ctx = await rollbackParts();
    const c = counted(ctx.store, undeclared);
    const result = await rollback(c.proxy, ctx);
    expect(result.status).toBe("blocked");
    expect(failed(result)).toEqual(["restore_fenced"]);
    expect(c.total()).toBe(0);
  });
  it("apply through an undeclared connector throws and reads nothing", async () => {
    const ctx = await rollbackParts();
    const c = counted(ctx.store, undeclared);
    await expect(rollback(c.proxy, ctx, { mode: "apply" })).rejects.toMatchObject({ code: "MEMORY_SNAPSHOT_RESTORE_UNFENCED" });
    expect(c.total()).toBe(0);
  });
  it("control: a built-in store rolls back", async () => {
    const ctx = await rollbackParts();
    const result = await rollback(ctx.store, ctx, { mode: "apply" });
    expect(failed(result)).toEqual([]);
    expect(result.applied).toBe(true);
  });
});


// A consolidation apply checks the receipt it writes (the stamped one).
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


describe("the checks see the receipt the apply writes", () => {
  it("(A) a held record with no orgId that a stamped record would move to acme is blocked with a named check, never thrown", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [] });
    const parts = await partsFor(store, true);
    for (const mode of ["dry_run", "apply"] as const) {
      const result = await run(store, parts, { identity: { orgId: "acme" }, mode });
      expect(result.status).toBe("blocked");
      expect(result.applied).toBe(false);
      expect(failed(result)).toEqual(["mutation_targets_available"]); // the stamped record names acme, the held one none: another tenancy
    }
    const held = await store.list(undefined, { allTenants: true });
    expect(held.map((r) => [r.id, r.orgId, r.content])).toEqual([[parts.heldId, undefined, HELD.content]]);
  });
  it("(B) a held acme record replaced by a legacy add_record with no orgId applies under identity acme and keeps orgId acme", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store, true);
    const result = await run(store, parts, { identity: { orgId: "acme" } });
    expect(failed(result)).toEqual([]);
    expect(result.applied).toBe(true);
    const records = await store.list(undefined, { allTenants: true });
    expect(records.map((r) => [r.id, r.orgId, r.content])).toEqual([[parts.heldId, "acme", POLICY.content]]);
  });
  it("the result's actions and summary carry the stamp", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({ ...HELD, tags: [], orgId: "acme" });
    const parts = await partsFor(store, false);
    const result = await run(store, parts, { identity: { orgId: "acme" }, mode: "dry_run" });
    const adds = result.actions.flatMap((a) => (a.proposedMutation?.kind === "add_record" ? [a.proposedMutation.record.orgId] : []));
    expect(adds).toEqual(["acme"]);
  });
});


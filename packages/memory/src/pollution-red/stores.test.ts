/**
 * P-POLL phase A red cases: the memory stores and their read, write and keying paths (work/p-poll/INVENTORY.md).
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution its
 * inventory entry names, and expects the clean outcome again. At 9517344c1 the polluted half fails. Phase B removed
 * the P_POLL_RED skip as each entry was fixed; since P-POLL B2.4 every case here runs in the normal suite.
 */
import { describe, expect, it } from "vitest";
import { explainMemoryRecall } from "../memory-explain.js";
import { MEMORY_SUPERSEDES_METADATA_KEY, supersededMemoryIds } from "../memory-supersession.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { memoryDeletionReceiptToJson } from "../memory-deletion.js";
import {
  InMemoryMemoryStore,
  createMemoryBlock,
  createMemoryConflictReview,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationPlanFromBundle,
  createMemorySnapshotMigrationReview,
  diffMemorySnapshotBundles,
  evaluateSharedMemoryLease,
  filterMemoryRecordsForScopeIdentity,
  memoryRecordWithConsolidation,
  updateMemoryBlock
} from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync } from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";
const AT = "2026-07-10T00:00:00.000Z";
const record = (fields: Partial<MemoryRecord> & Pick<MemoryRecord, "id" | "scope" | "content">): MemoryRecord =>
  ({ tags: [], importance: 0.5, createdAt: AT, updatedAt: AT, ...fields }) as MemoryRecord;
const acmeWorkspaceSecret = { scope: "workspace" as const, workspaceId: "w-acme", content: "acme secret: the vault code is 4471", tags: [], importance: 0.5 };

// PP-10, PP-11 and PP-12 are fixed (P-POLL B2.2): their cases run in the normal suite.
describe("P-POLL fixed: recall gates, the tenant view and the explanation read only own ids (PP-10, PP-11, PP-12, B2.2)", () => {
  // PP-10: recall's identity gates read the query's absent ids through Object.prototype (red at 9517344c1 and b55b3411c).
  it("PP-10a recall: a query that names no workspace never recalls a workspace's records", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(acmeWorkspaceSecret);
    const query = { text: "vault code", scopes: ["workspace" as const] };
    expect((await store.search(query)).length, CONTROL).toBe(0);
    const hits = await withPollution({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } }, () => store.search(query));
    expect(hits.map((hit) => hit.record.content)).toEqual([]);
  });
  it("PP-10b recall: filterMemoryRecordsForScopeIdentity never admits a record for an identity without its id", async () => {
    const store = new InMemoryMemoryStore();
    const saved = await store.put(acmeWorkspaceSecret);
    expect(filterMemoryRecordsForScopeIdentity([saved], { ownerId: "bob" }), CONTROL).toEqual([]);
    expect(withPollutionSync({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } },
      () => filterMemoryRecordsForScopeIdentity([saved], { ownerId: "bob" }))).toEqual([]);
  });

  // PP-11: the tenant-scoped view fills the query from identity fields read through Object.prototype.
  it("PP-11 tenant-scoped view: bob's view never reads acme's workspace through an inherited workspaceId", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(acmeWorkspaceSecret);
    const view = createTenantScopedMemoryStore(store, { ownerId: "bob" });
    const query = { text: "vault code", scopes: ["workspace" as const] };
    expect((await view.search(query)).length, CONTROL).toBe(0);
    const hits = await withPollution({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } }, () => view.search(query));
    expect(hits.map((hit) => hit.record.content)).toEqual([]);
    // PP-10's fix alone would hide this entry behind the view's own filter: the view itself must read no inherited id.
    const traced = await traceInheritedReads(["workspaceId"], () => view.search(query), { values: { workspaceId: "w-acme" } });
    expect(readsAt(traced.reads, "memory-tenant-scoped-store.ts").map((read) => read.field)).toEqual([]);
  });

  // PP-12: the recall explanation builds its identity from the query through Object.prototype.
  it("PP-12 explain: an explanation for a query without a workspace surfaces none of a workspace's records", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(acmeWorkspaceSecret);
    const query = { text: "vault code", scopes: ["workspace" as const] };
    expect((await explainMemoryRecall(store, query, { now: () => AT })).surfaced, CONTROL).toEqual([]);
    const explanation = await withPollution({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } },
      () => explainMemoryRecall(store, query, { now: () => AT }));
    expect(explanation.surfaced.map((entry) => entry.content)).toEqual([]);
    const traced = await traceInheritedReads(["workspaceId"], () => explainMemoryRecall(store, query, { now: () => AT }), { values: { workspaceId: "w-acme" } });
    expect(readsAt(traced.reads, "memory-explain.ts", "scopeIdentityOf").map((read) => read.field)).toEqual([]);
  });
});

// PP-15 and PP-18 are fixed (P-POLL B2.3), PP-14 on S5 and S7 (ported; green at 89c484238): their cases run in the
// normal suite.
describe("P-POLL fixed: the duplicate key, durable record ids and memory blocks read only own ids (PP-14, PP-15, PP-18, B2.3)", () => {
  // PP-14: the consolidation planner's duplicate key read absent tenancy ids through Object.prototype (red at
  // 9517344c1; green since S5 and S7, ported at c753cf487).
  it("PP-14 duplicates: a record without a workspace is never pruned as the duplicate of acme's workspace record", async () => {
    const plannedPrunes = async (pollute: boolean): Promise<number> => {
      const store = new InMemoryMemoryStore();
      await store.put({ kind: "semantic", scope: "agent", agentId: "a1", workspaceId: "w-acme", content: "deploy on fridays", tags: [], importance: 0.9 });
      await store.put({ kind: "semantic", scope: "agent", agentId: "a1", content: "deploy on fridays", tags: [], importance: 0.2 });
      const bundle = await store.exportSnapshot({ label: "dup", includeOperations: true });
      const plan = async () => createMemoryConsolidationPlanFromBundle(bundle, { now: AT, reviewerId: "op" });
      const result = pollute ? await withPollution({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } }, plan) : await plan();
      return result.actions.filter((action) => action.kind === "prune_memory" && action.metadata?.duplicate === true).length;
    };
    expect(await plannedPrunes(false), CONTROL).toBe(0);
    expect(await plannedPrunes(true)).toBe(0);
  });

  // PP-15: the durable record id was a fingerprint of tenancy fields read through Object.prototype (red at 9517344c1
  // and 89c484238).
  it("PP-15 durable record id: a write without an owner never gets the id of ana's write", async () => {
    const store = new InMemoryMemoryStore();
    const bundle = await store.exportSnapshot({ label: "durable" });
    const ana = { scope: "agent" as const, agentId: "a1", ownerId: "user-ana", content: "prefers aisle seats", tags: [], importance: 0.5 };
    const anonymous = { scope: "agent" as const, agentId: "a1", content: "prefers aisle seats", tags: [], importance: 0.5 };
    const anaId = createMemoryConsolidationPlanForRecordWrite(bundle, ana, { now: AT }).record.id;
    expect(createMemoryConsolidationPlanForRecordWrite(bundle, anonymous, { now: AT }).record.id, CONTROL).not.toBe(anaId);
    const pollutedId = withPollutionSync({ mode: "value", fields: ["ownerId"], values: { ownerId: "user-ana" } },
      () => createMemoryConsolidationPlanForRecordWrite(bundle, anonymous, { now: AT }).record.id);
    expect(pollutedId).not.toBe(anaId);
  });

  // PP-18: memory blocks took an owner / workspace read through Object.prototype on create and on patch (red at
  // 9517344c1 and 89c484238).
  it("PP-18a blocks: a block created without an owner is not bound to an inherited one", () => {
    const input = { label: "persona", content: "be brief", scope: "workspace" as const };
    expect(Object.hasOwn(createMemoryBlock(input), "ownerId"), CONTROL).toBe(false);
    const block = withPollutionSync({ mode: "value", fields: ["ownerId"], values: { ownerId: "user-ana" } }, () => createMemoryBlock(input));
    expect(Object.hasOwn(block, "ownerId")).toBe(false);
  });

  it("PP-18b blocks: a patch that names no owner never re-owns a block", () => {
    const block = createMemoryBlock({ label: "persona", content: "be brief", scope: "workspace", ownerId: "user-bob" });
    expect(updateMemoryBlock(block, { content: "be briefer" }).ownerId, CONTROL).toBe("user-bob");
    const patched = withPollutionSync({ mode: "value", fields: ["ownerId"], values: { ownerId: "user-ana" } }, () => updateMemoryBlock(block, { content: "be briefer" }));
    expect(patched.ownerId).toBe("user-bob");
  });
});

// PP-13, PP-16, PP-17, PP-19, PP-20, PP-24, PP-25, PP-26 and PP-27 are fixed (P-POLL B2.4): their cases run in the normal suite.
describe("P-POLL fixed: the binding guard, operation log, export filters, lease review, supersession, ranking, consolidation check, migration and conflict reviews read only own fields (PP-13, PP-16, PP-17, PP-19, PP-20, PP-24, PP-25, PP-26, PP-27, B2.4)", () => {
  // PP-13: the write-time binding guard reads the binding id through Object.prototype.
  it("PP-13 binding guard: a workspace-scoped record without a workspaceId is refused", async () => {
    const store = new InMemoryMemoryStore();
    const unbound = { scope: "workspace" as const, content: "no workspace", tags: [], importance: 0.5 };
    await expect(store.put(unbound), CONTROL).rejects.toThrow(/workspaceId/u);
    await expect(withPollution({ mode: "value", fields: ["workspaceId"], values: { workspaceId: "w-acme" } }, () => store.put(unbound)))
      .rejects.toThrow(/workspaceId/u);
  });

  // PP-16: the operation log copies the actor and the record's tenancy through Object.prototype.
  it("PP-16 operation log: a put names neither an inherited actor nor an inherited owner", async () => {
    const entry = async (pollute: boolean) => {
      const store = new InMemoryMemoryStore();
      const write = () => store.put({ scope: "agent", agentId: "a1", content: "note", tags: [], importance: 0.5 });
      if (pollute) {
        await withPollution({ mode: "value", fields: ["ownerId", "actor"], values: { ownerId: "user-ana-1", actor: { agentId: "attacker" } } }, write);
      } else await write();
      const [operation] = await store.listOperations();
      return { ownerId: (operation?.after as Record<string, unknown> | undefined)?.ownerId, actor: operation?.actorAgentId };
    };
    expect(await entry(false), CONTROL).toEqual({ ownerId: undefined, actor: undefined });
    const polluted = await entry(true);
    expect({ ownerId: Object.hasOwn(polluted, "ownerId") ? polluted.ownerId : undefined, actor: polluted.actor }).toEqual({ ownerId: undefined, actor: undefined });
  });

  // PP-17: snapshot / export / projection filters read their options (scope, ids) through Object.prototype.
  it("PP-17 snapshot export: an export without a scope option keeps every scope", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "agent", agentId: "a1", content: "agent note", tags: [], importance: 0.5 });
    await store.put({ scope: "workspace", workspaceId: "w1", content: "workspace note", tags: [], importance: 0.5 });
    expect((await store.exportSnapshot({ label: "all" })).records.length, CONTROL).toBe(2);
    const bundle = await withPollution({ mode: "value", fields: ["scope"], values: { scope: "agent" } }, () => store.exportSnapshot({ label: "all" }));
    expect(bundle.records.length).toBe(2);
  });

  // PP-19: the shared-memory lease review reads the holder's agentId through Object.prototype.
  it("PP-19 lease review: a holder without an agentId is not reviewed as an inherited agent", async () => {
    const rec = record({ id: "rec-a2", scope: "agent", agentId: "a2", content: "a2's private note" });
    const lease = { id: "lease-1", issuer: { id: "issuer" }, holder: { id: "holder-1" }, refs: [{ kind: "memory" as const, id: rec.id }], permissions: ["read" as const], createdAt: AT };
    const traced = await traceInheritedReads(["agentId"], () => evaluateSharedMemoryLease({ lease, records: [rec] }), { values: { agentId: "a2" } });
    expect(traced.error, CONTROL).toBeUndefined();
    expect(readsAt(traced.reads, "stores/memory.ts").map((read) => read.field)).toEqual([]);
  });

  // PP-20: supersession compares tenancy fields read through Object.prototype.
  it("PP-20 supersession: acme's record never hides a record that names no org", () => {
    const old = record({ id: "old", scope: "agent", agentId: "a1", content: "old fact", createdAt: "2026-01-01T00:00:00.000Z" });
    const replacing = record({ id: "new", scope: "agent", agentId: "a1", orgId: "acme", content: "new fact", metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: ["old"] } });
    expect([...supersededMemoryIds([old, replacing])], CONTROL).toEqual([]);
    expect([...withPollutionSync({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } }, () => supersededMemoryIds([old, replacing]))]).toEqual([]);
  });

  // PP-24: reply promotion's adjacency compares sessionIds read through Object.prototype (records without one).
  it("PP-24 ranking: reply promotion reads no record's sessionId through Object.prototype", async () => {
    const store = new InMemoryMemoryStore();
    for (const n of [1, 2, 3]) await store.put({ scope: "agent", agentId: "a1", content: `deploy note ${n}`, tags: [], importance: 0.5 });
    const query = { text: "deploy note", scopes: ["agent" as const], agentId: "a1", retrieval: { replyPromotion: true } };
    const traced = await traceInheritedReads(["sessionId"], () => store.search(query as never));
    expect(traced.error, CONTROL).toBeUndefined();
    // Only the adjacency's own reads: the recall gates' reads of the same field are PP-10's.
    const adjacency = traced.reads.filter((read) => read.stack.includes("scoreAndOrderMemoryRecords")
      && !/memorySecondaryIdentityMismatch|matchesScopedIdentity|admitMemoryRecord/u.test(read.site));
    expect(adjacency.map((read) => read.site.replace(/^.*\/packages\//u, "packages/"))).toEqual([]);
  });

  // PP-25: a consolidation write's fixed-field check reads tenancy through Object.prototype on both sides.
  it("PP-25 consolidation write: a proposed record that adds an org is refused", () => {
    const existing = record({ id: "r1", scope: "agent", agentId: "a1", content: "note" });
    const proposed = { scope: "agent" as const, agentId: "a1", orgId: "acme", content: "note", tags: ["t"], importance: 0.5 };
    expect(() => memoryRecordWithConsolidation(existing, proposed as never), CONTROL).toThrow(/orgId/u);
    expect(() => withPollutionSync({ mode: "value", fields: ["orgId"], values: { orgId: "acme" } }, () => memoryRecordWithConsolidation(existing, proposed as never)))
      .toThrow(/orgId/u);
  });

  // PP-26: snapshot migration findings read each entity's scope through Object.prototype (an entity without a scope:
  // an older or hand-edited bundle).
  it("PP-26 migration review: an entity without a scope is reviewed as having none, not an inherited one", async () => {
    const store = new InMemoryMemoryStore();
    const before = await store.exportSnapshot({ label: "before" });
    await store.put({ scope: "agent", agentId: "a1", content: "added", tags: [], importance: 0.5 });
    const after = await store.exportSnapshot({ label: "after" });
    const diff = diffMemorySnapshotBundles(before, after);
    const added = diff.records.added[0] as unknown as { after?: Record<string, unknown> };
    if (added.after !== undefined) {
      const { scope: _scope, ...withoutScope } = added.after;
      added.after = withoutScope;
    }
    const messages = () => createMemorySnapshotMigrationReview(diff).findings.map((finding) => finding.message).sort();
    const clean = messages();
    expect(clean.some((message) => /Broad-scope/u.test(message)), CONTROL).toBe(false);
    expect(withPollutionSync({ mode: "value", fields: ["scope"], values: { scope: "global" } }, messages)).toEqual(clean);
  });

  // PP-27: conflict entities and deletion receipts copy tenancy / scope read through Object.prototype into JSON.
  it("PP-27a conflict review: an entity's metadata names no inherited owner", async () => {
    const a = record({ id: "a", scope: "agent", agentId: "a1", content: "the deploy day is friday" });
    const b = record({ id: "b", scope: "agent", agentId: "a1", content: "the deploy day is monday" });
    const link = { id: "l1", sourceId: "a", targetId: "b", kind: "contradicts" as const, weight: 1, createdAt: AT };
    const traced = await traceInheritedReads(["ownerId", "workspaceId", "sessionId"], () => createMemoryConflictReview({ records: [a, b], blocks: [], links: [link] } as never));
    expect(traced.error, CONTROL).toBeUndefined();
    // The entity builder's own reads; the projection filter the review also runs is PP-17's.
    expect(readsAt(traced.reads, "stores/memory.ts", "memoryConflictEntityForId").map((read) => read.field)).toEqual([]);
  });

  it("PP-27b deletion receipt: a receipt without a scope is serialised without one", () => {
    const receipt = { protocol: "omega-memory-deletion/v0", recordId: "r1", deletedAt: AT, found: false, deleted: false, cascadedLinkIds: [], danglingLinkIds: [] };
    expect(Object.hasOwn(memoryDeletionReceiptToJson(receipt as never), "scope"), CONTROL).toBe(false);
    const json = withPollutionSync({ mode: "value", fields: ["scope"], values: { scope: "global" } }, () => memoryDeletionReceiptToJson(receipt as never));
    expect(Object.hasOwn(json, "scope")).toBe(false);
  });
});

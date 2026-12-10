/**
 * S5 + S7 pair test (round 0d): S5's consolidation claim, proven on S5 (49002597f) merged with S7 (e83dba562).
 *
 * S5's claim: two organizations' identical records are never one duplicate group, and a consolidation never merges
 * or deletes across organizations. S5 added `orgId` to the planner's duplicate key (`duplicateMemoryRecordIds` in
 * `stores/memory.ts`), but that key was still `stableFingerprint(...)`, a 32-bit FNV-1a hash of the tuple and the
 * text. Two orgs' DIFFERENT records whose hashes collide were therefore one duplicate group, and the plan proposed
 * the weaker org's record for pruning (the pollution verify's HIGH-3). S7's round 5 keys the map on the canonical
 * tuple and text themselves (`canonicalMemoryJson`). On the merge S7's key line supersedes S5's hash and S5's `orgId`
 * line stays, so the claim holds for collisions too.
 *
 * Red with S5's key restored (`stores/memory.ts` as at 49002597f): the collision tests below fail, because the plan
 * prunes one org's record as the other org's duplicate (it has no same-org twin left), and an approved apply would
 * delete it. Green on the merge.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply,
  type MemoryConsolidationPlan,
  type MemoryStore
} from "./stores/memory.js";
import { canonicalMemoryJson } from "./stores/memory-store-guards.js";
import type { MemoryRecord, MemoryScope } from "./types.js";

const NOW = "2030-01-01T00:00:00.000Z";
const ACME = "org-acme";
const GLOBEX = "org-globex";
type Org = typeof ACME | typeof GLOBEX;
interface Shape { readonly scope: MemoryScope; readonly workspaceId?: string; readonly agentId?: string; readonly ownerId?: string; readonly sessionId?: string }

/**
 * Cross-org pairs whose S5 duplicate keys collide. The first is the pollution verify's pair (its `fnv/find.py`). The
 * second was found the same way, for two orgs that reuse a workspace and agent id (the case S5's `orgId` line was
 * written for): `s5DuplicateKey` of 2^17 numbered acme texts in a map, then 2^17 numbered globex texts looked up in it.
 */
const COLLISIONS = [
  { name: "org scope (2d213d23)", key: "2d213d23", shape: { scope: "org" }, acme: "vendor invoices above 50000 need two approvers ref 11038", globex: "globex note number 18165" },
  { name: "workspace scope, shared workspace and agent id (5ddc276f)", key: "5ddc276f", shape: { scope: "workspace", workspaceId: "default", agentId: "assistant" }, acme: "release train freezes on fridays ticket 70627", globex: "globex onboarding checklist item 20523" }
] as const satisfies readonly { name: string; key: string; shape: Shape; acme: string; globex: string }[];

/** S5's duplicate key at 49002597f, restated: FNV-1a (32-bit) of the canonical tuple and normalized text. */
function s5DuplicateKey(record: MemoryRecord): string {
  const canonical = canonicalMemoryJson({
    scope: record.scope,
    ownerId: record.ownerId ?? null, orgId: record.orgId ?? null,
    workspaceId: record.workspaceId ?? null,
    agentId: record.agentId ?? null,
    sessionId: record.sessionId ?? null,
    kind: record.kind ?? null,
    content: record.content.trim().replace(/\s+/g, " ").toLowerCase()
  });
  let hash = 0x811c9dc5;
  for (const char of canonical) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** The same text as one org's own weaker copy: other case and spacing, so it normalizes to the same content. */
const copyOf = (text: string): string => `  ${text.replace(" ", "   ").toUpperCase()} `;

const put = (store: MemoryStore, shape: Shape, orgId: Org, content: string, importance: number): Promise<MemoryRecord> =>
  store.put({ ...shape, orgId, kind: "semantic", content, tags: [], importance });

function duplicatePrunes(plan: MemoryConsolidationPlan): string[] {
  return plan.actions
    .filter((action) => action.kind === "prune_memory" && action.metadata?.duplicate === true)
    .flatMap((action) => action.recordIds)
    .sort();
}

/** The fields S7's duplicate key compares: the whole tenancy tuple, the kind, and the normalized text. */
function duplicateIdentity(record: MemoryRecord): string {
  return canonicalMemoryJson({
    scope: record.scope,
    ownerId: record.ownerId ?? null, orgId: record.orgId ?? null,
    workspaceId: record.workspaceId ?? null,
    agentId: record.agentId ?? null,
    sessionId: record.sessionId ?? null,
    kind: record.kind ?? null,
    content: record.content.trim().replace(/\s+/g, " ").toLowerCase()
  });
}

/**
 * Every record the plan prunes as a duplicate keeps a same-org twin: an unpruned record of the SAME org with the same
 * tenancy tuple, kind and normalized text. So no org loses a record because another org holds a similar one. (A
 * duplicate prune names one record per action, so checking each action for one org would prove nothing; this checks
 * the group's keeper instead, and fails under S5's 32-bit key, where a colliding record of the other org is the
 * keeper.)
 */
function expectEachDuplicatePruneKeepsASameOrgTwin(plan: MemoryConsolidationPlan, records: readonly MemoryRecord[]): void {
  const pruned = new Set(duplicatePrunes(plan));
  expect(pruned.size).toBeGreaterThan(0);
  const byId = new Map(records.map((record) => [record.id, record]));
  const orphaned = [...pruned].filter((id) => {
    const record = byId.get(id);
    if (!record) return true;
    return !records.some((other) => !pruned.has(other.id) && (other.orgId ?? null) === (record.orgId ?? null)
      && duplicateIdentity(other) === duplicateIdentity(record));
  });
  expect(orphaned.map((id) => byId.get(id)?.content ?? id)).toEqual([]);
}

async function planFor(store: InMemoryMemoryStore): Promise<MemoryConsolidationPlan> {
  const bundle = await store.exportSnapshot({ label: "s5-s7-pair", includeOperations: true });
  return createMemoryConsolidationPlanFromBundle(bundle, { now: NOW, reviewerId: "op" });
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("S5 + S7 on the merge: a consolidation never groups, merges or deletes across orgs", () => {
  it.each(COLLISIONS)("precondition, $name: S5's 32-bit key is the same for the two orgs' different records", async ({ key, shape, acme, globex }) => {
    const store = new InMemoryMemoryStore();
    const a = await put(store, shape, ACME, acme, 0.5);
    const g = await put(store, shape, GLOBEX, globex, 0.9);
    expect(a.content).not.toBe(g.content);
    expect([s5DuplicateKey(a), s5DuplicateKey(g)]).toEqual([key, key]);
  });

  it.each(COLLISIONS.flatMap((pair) => [
    { ...pair, weaker: ACME as Org },
    { ...pair, weaker: GLOBEX as Org }
  ]))("$name, $weaker weaker: the pair stays in two groups; neither org's record is pruned, each org's own copy still is", async ({ shape, acme, globex, weaker, key }) => {
    const store = new InMemoryMemoryStore();
    const a = await put(store, shape, ACME, acme, weaker === ACME ? 0.5 : 0.9);
    const g = await put(store, shape, GLOBEX, globex, weaker === GLOBEX ? 0.5 : 0.9);
    const aCopy = await put(store, shape, ACME, copyOf(acme), 0.3);
    const gCopy = await put(store, shape, GLOBEX, copyOf(globex), 0.3);
    expect(new Set([a, g, aCopy, gCopy].map(s5DuplicateKey))).toEqual(new Set([key]));

    const plan = await planFor(store);
    // With S5's key all four are one group: the stronger org's record is kept and the weaker org's is pruned too.
    expectEachDuplicatePruneKeepsASameOrgTwin(plan, [a, g, aCopy, gCopy]);
    expect(duplicatePrunes(plan)).toEqual([aCopy.id, gCopy.id].sort());
  });

  const SHARED_IDS: readonly [string, Shape][] = [
    ["org", { scope: "org" }],
    ["workspace (reused workspace and agent id)", { scope: "workspace", workspaceId: "default", agentId: "assistant" }],
    ["agent (reused agent id)", { scope: "agent", agentId: "assistant" }],
    ["user (reused user id)", { scope: "user", ownerId: "user-1" }],
    ["session (reused session id)", { scope: "session", sessionId: "session-1" }]
  ];

  it.each(SHARED_IDS)("S5's claim, %s scope: two orgs' identical records are not one duplicate group; the same org's copy is", async (_name, shape) => {
    const store = new InMemoryMemoryStore();
    const a = await put(store, shape, ACME, "Deploys freeze on Fridays.", 0.9);
    const g = await put(store, shape, GLOBEX, "Deploys freeze on Fridays.", 0.6);
    const aCopy = await put(store, shape, ACME, copyOf("deploys freeze on fridays."), 0.4);

    const plan = await planFor(store);
    expectEachDuplicatePruneKeepsASameOrgTwin(plan, [a, g, aCopy]);
    expect(duplicatePrunes(plan)).toEqual([aCopy.id]);
  });

  it("plan, receipt, rehearsal and apply over one file store holding both orgs: each org loses only its own copies; every other record keeps every field", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-s5-s7-pair-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { embedder: null });
    const [orgPair, workspacePair] = COLLISIONS;
    const identical = { scope: "workspace", workspaceId: "default", agentId: "assistant" } as const;
    // The org-scope collision has acme weaker, the workspace-scope one globex weaker: S5's key deletes one record of each.
    await put(store, orgPair.shape, ACME, orgPair.acme, 0.5);
    await put(store, orgPair.shape, GLOBEX, orgPair.globex, 0.9);
    await put(store, workspacePair.shape, ACME, workspacePair.acme, 0.9);
    await put(store, workspacePair.shape, GLOBEX, workspacePair.globex, 0.5);
    await put(store, identical, ACME, "Deploys freeze on Fridays.", 0.8);
    await put(store, identical, GLOBEX, "Deploys freeze on Fridays.", 0.7);
    const copies = [
      await put(store, orgPair.shape, ACME, copyOf(orgPair.acme), 0.3),
      await put(store, orgPair.shape, GLOBEX, copyOf(orgPair.globex), 0.4),
      await put(store, workspacePair.shape, ACME, copyOf(workspacePair.acme), 0.4),
      await put(store, workspacePair.shape, GLOBEX, copyOf(workspacePair.globex), 0.3),
      await put(store, identical, ACME, copyOf("deploys freeze on fridays."), 0.35)
    ];
    const copyIds = copies.map((record) => record.id).sort();
    const before = await new FileMemoryStore(file, { embedder: null }).list();
    expect(before).toHaveLength(11);

    const bundle = await store.exportSnapshot({ label: "s5-s7-pair", includeOperations: true });
    const plan = createMemoryConsolidationPlanFromBundle(bundle, { now: NOW, reviewerId: "op" });
    expectEachDuplicatePruneKeepsASameOrgTwin(plan, before);
    expect(duplicatePrunes(plan)).toEqual(copyIds);

    const receipt = createMemoryConsolidationReceipt(plan, {
      now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved",
      reviewEvidenceRefs: ["review:s5-s7-pair"], evalEvidenceRefs: ["eval:s5-s7-pair"], requireEvalEvidence: true
    });
    expect(receipt.status).toBe("ready");
    const rehearsal = rehearseMemoryConsolidationApply(receipt, {
      now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:s5-s7-pair"],
      rehearsedActionIds: receipt.actions.map((action) => action.id)
    });
    expect(rehearsal.status).toBe("ready");
    const applied = await applyMemoryConsolidationReceipt({
      memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op"
    });
    expect(applied).toMatchObject({ status: "applied", applied: true });
    expect([...applied.prunedRecordIds].sort()).toEqual(copyIds);
    expect(applied.changedRecordIds.filter((id) => !copyIds.includes(id))).toEqual([]);

    const after = await new FileMemoryStore(file, { embedder: null }).list();
    for (const org of [ACME, GLOBEX]) {
      const kept = before.filter((record) => record.orgId === org && !copyIds.includes(record.id));
      expect(kept).toHaveLength(3);
      expect(after.filter((record) => record.orgId === org).sort((l, r) => l.id.localeCompare(r.id)))
        .toEqual(kept.sort((l, r) => l.id.localeCompare(r.id)));
    }
    expect(after).toHaveLength(6);
  });
});

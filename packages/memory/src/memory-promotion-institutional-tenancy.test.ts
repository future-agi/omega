/**
 * S7 (round 0d): writing an approval is idempotent per decision receipt WITHIN ONE TENANCY, never across one.
 *
 * `writeInstitutionalMemory` returns the record an approval already produced instead of writing a second one.
 * It finds that record over the administrator's `list()`, which returns every tenant's records, and it matched
 * on the decision receipt's id and hash alone. The tenancy is chosen when the approval is written
 * (`options.tenancy`; neither the candidate nor its receipt names one), so a caller writing a receipt that
 * another tenancy had already written got that tenancy's record back (its id, its content and its tenant ids)
 * and no record of its own. A blank, null or non-string tenant id, and any `agent` candidate, also passed the
 * tenant check and reached that lookup.
 *
 * Within one tenancy the lookup also requires the record to be this approval's: its approved text, its kind when
 * the candidate proposes one, and its stamp (protocol and candidate id). A receipt id and hash are no secret, and any
 * tenant view may write into the shared `global` scope, so a record carrying the receipt that someone else wrote
 * there was handed back in place of the approved text, which was then never stored. An EXACT copy did the same when
 * recall never serves it (expired, quarantined, without the `institutional` tag) or when it names another approver:
 * the lookup now also requires the institutional and proposed tags, every field of the stamp the decision fixes
 * (fingerprint, approver, approval time, proposer), and a record that has not expired and is not quarantined. A
 * record retired as history (a closed bi-temporal envelope, or one a later record supersedes) is still returned, so
 * writing an approval again never brings a retired fact back.
 *
 * Per-tenancy records of one approval share their scope, kind and text, so the consolidation planner's duplicate
 * key must tell their tenancies apart too: it had no `orgId`, and proposed pruning one org's record as a duplicate
 * of another org's. The key line is byte-identical to S5's (49002597f), so either may land first.
 *
 * These tests are the attacks. The positive twins prove the idempotency the lookup exists for still holds.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemoryConsolidationPlanFromBundle,
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryConsolidationPlan,
  type MemoryStore
} from "./stores/memory.js";
import { canonicalMemoryJson } from "./stores/memory-store-guards.js";
import { createTenantScopedMemoryStore, MemoryTenantScopeError } from "./memory-tenant-scoped-store.js";
import {
  createMemoryPromotionQueue,
  MemoryPromotionTenancyError,
  OMEGA_MEMORY_PROMOTION_PROTOCOL,
  writeInstitutionalMemory,
  type InstitutionalMemoryTenancy,
  type WriteInstitutionalMemoryOptions
} from "./memory-promotion-queue.js";
import { MEMORY_QUARANTINE_METADATA_KEY, memoryQuarantineVerdict } from "./memory-quarantine.js";
import { MEMORY_SUPERSEDES_METADATA_KEY } from "./memory-supersession.js";
import { createBitemporalEnvelope } from "./temporal/index.js";
import { ingestMemoryDocument, sameTenancy } from "./ingest/pipeline.js";
import type { MemoryDocumentBinding } from "./ingest/types.js";
import type { JsonObject, JsonValue, MemoryKind, MemoryRecord, MemoryScope } from "./types.js";

const CONTENT = "Vendor invoices above 50000 need two approvers from finance.";
const TENANT_FIELDS = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const;
type TenantField = (typeof TENANT_FIELDS)[number];
const ACME = "org-acme-7f3a";
const GLOBEX = "org-globex-91c2";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** One candidate for `scope`, approved by a person. A fixed `clock` lets two queues mint the same receipt. */
function approval(scope: MemoryScope, clock?: string) {
  const queue = createMemoryPromotionQueue(clock === undefined ? {} : { now: () => clock });
  const candidate = queue.propose({ content: CONTENT, proposedBy: { kind: "agent", id: "ap-bot" }, proposedScope: scope });
  const decision = queue.decide({ candidateId: candidate.id, verdict: "approve", reviewer: { kind: "human", id: "controller" }, authenticatedCaller: { id: "controller" } });
  return { queue, decision };
}

/** Ids of what a caller bearing `tenancy` recalls in `scope`. */
async function recalledIds(store: MemoryStore, scope: MemoryScope, tenancy: InstitutionalMemoryTenancy): Promise<string[]> {
  const hits = await store.search({ text: "vendor invoices approvers finance", scopes: [scope], ...tenancy });
  return hits.map((hit) => hit.record.id).sort();
}

/**
 * `mine` is the caller's own record: a new id, exactly the caller's tenant ids, and neither the other record's id
 * nor any tenant id of the other tenancy that the caller did not name itself.
 */
function expectOwnRecord(mine: MemoryRecord, theirs: MemoryRecord, scope: MemoryScope, tenancy: InstitutionalMemoryTenancy): void {
  expect(mine.id).not.toBe(theirs.id);
  expect(mine.scope).toBe(scope);
  for (const field of TENANT_FIELDS) expect(mine[field]).toBe(tenancy[field]);
  const text = JSON.stringify(mine);
  expect(text).not.toContain(theirs.id);
  for (const field of TENANT_FIELDS) {
    const value = theirs[field];
    if (value !== undefined && value !== tenancy[field]) expect(text).not.toContain(JSON.stringify(value));
  }
}

/** A store that records every call, to prove a refused write never reads the store. */
function counting(inner: MemoryStore): { store: MemoryStore; calls: string[] } {
  const calls: string[] = [];
  const store: MemoryStore = {
    put: async (record, opts) => (calls.push("put"), inner.put(record, opts)),
    search: async (query) => (calls.push("search"), inner.search(query)),
    list: async (scope) => (calls.push("list"), inner.list(scope)),
    delete: async (id, opts) => (calls.push("delete"), inner.delete(id, opts))
  };
  return { store, calls };
}

async function tempStoreFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-s7-institutional-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}

/** For each tenant-bound scope, two tenancies that differ in the id the scope is bound to. */
const BY_SCOPE: ReadonlyArray<readonly [MemoryScope, InstitutionalMemoryTenancy, InstitutionalMemoryTenancy]> = [
  ["org", { orgId: ACME }, { orgId: GLOBEX }],
  ["workspace", { workspaceId: "ws-acme-4410" }, { workspaceId: "ws-globex-2207" }],
  ["user", { ownerId: "user-ana-1" }, { ownerId: "user-bo-2" }],
  ["session", { sessionId: "sess-acme-3", ownerId: "user-ana-1" }, { sessionId: "sess-globex-4", ownerId: "user-bo-2" }],
  ["agent", { agentId: "agent-acme-5" }, { agentId: "agent-globex-6" }]
];

/** Tenancies that share the scope's own id and differ in another id, or name it on one side only. */
const SECONDARY: ReadonlyArray<readonly [string, MemoryScope, InstitutionalMemoryTenancy, InstitutionalMemoryTenancy]> = [
  ["two workspaces of one org", "org", { orgId: ACME, workspaceId: "ws-1" }, { orgId: ACME, workspaceId: "ws-2" }],
  ["a workspace on one side only", "org", { orgId: ACME, workspaceId: "ws-1" }, { orgId: ACME }],
  ["two users of one org", "org", { orgId: ACME, ownerId: "user-ana-1" }, { orgId: ACME, ownerId: "user-bo-2" }],
  ["two agents of one org", "org", { orgId: ACME, agentId: "agent-1" }, { orgId: ACME, agentId: "agent-2" }],
  ["two sessions of one org", "org", { orgId: ACME, sessionId: "s-1" }, { orgId: ACME, sessionId: "s-2" }],
  ["two orgs reusing one workspace id", "workspace", { workspaceId: "default", orgId: ACME }, { workspaceId: "default", orgId: GLOBEX }],
  ["an org on one side only, one workspace id", "workspace", { workspaceId: "default", orgId: ACME }, { workspaceId: "default" }],
  ["two users of one shared session", "session", { sessionId: "standup", ownerId: "user-ana-1" }, { sessionId: "standup", ownerId: "user-bo-2" }],
  ["a user on one side only, one session", "session", { sessionId: "standup", ownerId: "user-ana-1" }, { sessionId: "standup" }],
  ["two orgs reusing one agent id", "agent", { agentId: "omega-chat", orgId: ACME }, { agentId: "omega-chat", orgId: GLOBEX }]
];

describe("a receipt another tenancy already wrote is never handed back", () => {
  it("B writes the receipt A wrote and gets a record of its own, with nothing of A's in it", async () => {
    const { decision } = approval("org");
    const store = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } });
    const aAsWritten = JSON.stringify(a);

    const b = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: GLOBEX } });

    expectOwnRecord(b, a, "org", { orgId: GLOBEX });
    expect(b.content).toBe(CONTENT);
    const institutional = b.metadata?.institutional as { decisionReceiptId?: string; decisionHash?: string };
    expect(institutional.decisionReceiptId).toBe(decision.receipt.id);
    expect(institutional.decisionHash).toBe(decision.receipt.entryHash);
    const all = await store.list();
    expect(all.map((record) => record.id).sort()).toEqual([a.id, b.id].sort());
    expect(JSON.stringify(all.find((record) => record.id === a.id))).toBe(aAsWritten);
    expect(await recalledIds(store, "org", { orgId: ACME })).toEqual([a.id]);
    expect(await recalledIds(store, "org", { orgId: GLOBEX })).toEqual([b.id]);
  });

  it.each(BY_SCOPE)("%s scope: two tenancies get a record each, and each retry gets its own", async (scope, tenancyA, tenancyB) => {
    const { decision } = approval(scope);
    const store = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(store, decision, { tenancy: tenancyA });
    const b = await writeInstitutionalMemory(store, decision, { tenancy: tenancyB });

    expectOwnRecord(b, a, scope, tenancyB);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: tenancyB })).id).toBe(b.id);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: tenancyA })).id).toBe(a.id);
    expect(await store.list()).toHaveLength(2);
    expect(await recalledIds(store, scope, tenancyA)).toEqual([a.id]);
    expect(await recalledIds(store, scope, tenancyB)).toEqual([b.id]);
  });

  it.each(SECONDARY)("%s: a record each", async (_name, scope, tenancyA, tenancyB) => {
    const { decision } = approval(scope);
    const store = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(store, decision, { tenancy: tenancyA });
    const b = await writeInstitutionalMemory(store, decision, { tenancy: tenancyB });

    expectOwnRecord(b, a, scope, tenancyB);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: tenancyB })).id).toBe(b.id);
    expect(await store.list()).toHaveLength(2);
  });

  it("global scope: a record stamped with one org's id is not handed to another org, nor to a writer naming none", async () => {
    const { decision } = approval("global");
    const store = new InMemoryMemoryStore();
    const acme = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } });
    const globex = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: GLOBEX } });
    const shared = await writeInstitutionalMemory(store, decision);

    expectOwnRecord(globex, acme, "global", { orgId: GLOBEX });
    expectOwnRecord(shared, acme, "global", {});
    expectOwnRecord(shared, globex, "global", {});
    expect((await writeInstitutionalMemory(store, decision, { tenancy: {} })).id).toBe(shared.id);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: GLOBEX } })).id).toBe(globex.id);
    expect(await store.list()).toHaveLength(3);
  });

  it("two tenants whose own queues mint the same receipt (same text, reviewer id and clock) get a record each", async () => {
    const clock = "2026-10-21T09:00:00.000Z";
    const acme = approval("org", clock);
    const globex = approval("org", clock);
    expect(globex.decision.receipt.id).toBe(acme.decision.receipt.id);
    expect(globex.decision.receipt.entryHash).toBe(acme.decision.receipt.entryHash);
    const store = new InMemoryMemoryStore();

    const a = await writeInstitutionalMemory(store, acme.decision, { tenancy: { orgId: ACME }, queue: acme.queue });
    const b = await writeInstitutionalMemory(store, globex.decision, { tenancy: { orgId: GLOBEX }, queue: globex.queue });

    expectOwnRecord(b, a, "org", { orgId: GLOBEX });
    expect(await recalledIds(store, "org", { orgId: GLOBEX })).toEqual([b.id]);
  });

  it("one store file opened by two processes: B's process gets B's record, and a restarted A finds A's", async () => {
    const file = await tempStoreFile();
    const { decision } = approval("workspace");
    const a = await writeInstitutionalMemory(new FileMemoryStore(file), decision, { tenancy: { workspaceId: "ws-acme-4410" } });
    const b = await writeInstitutionalMemory(new FileMemoryStore(file), decision, { tenancy: { workspaceId: "ws-globex-2207" } });

    expectOwnRecord(b, a, "workspace", { workspaceId: "ws-globex-2207" });
    const restarted = await writeInstitutionalMemory(new FileMemoryStore(file), decision, { tenancy: { workspaceId: "ws-acme-4410" } });
    expect(restarted.id).toBe(a.id);
    expect((await new FileMemoryStore(file).list()).map((record) => record.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("through tenant views: a view never gets back a record the other tenant's view wrote", async () => {
    const inner = new InMemoryMemoryStore();
    // A global record is visible to every org, so a view's list() alone does not keep it from another org.
    const global = approval("global").decision;
    const a = await writeInstitutionalMemory(createTenantScopedMemoryStore(inner, { orgId: ACME }), global, { tenancy: { orgId: ACME } });
    const b = await writeInstitutionalMemory(createTenantScopedMemoryStore(inner, { orgId: GLOBEX }), global, { tenancy: { orgId: GLOBEX } });
    expectOwnRecord(b, a, "global", { orgId: GLOBEX });

    // An identity that names a workspace but no org sees every org's records in that workspace.
    const workspace = approval("workspace").decision;
    const acmeWs = createTenantScopedMemoryStore(inner, { orgId: ACME, workspaceId: "default" });
    const c = await writeInstitutionalMemory(acmeWs, workspace, { tenancy: { orgId: ACME, workspaceId: "default" } });
    const noOrgWs = createTenantScopedMemoryStore(inner, { workspaceId: "default" });
    const d = await writeInstitutionalMemory(noOrgWs, workspace, { tenancy: { workspaceId: "default" } });
    expectOwnRecord(d, c, "workspace", { workspaceId: "default" });
    expect(await inner.list()).toHaveLength(4);
  });

  it("a tenant view still refuses a write under another tenant's ids, and hands nothing back", async () => {
    const inner = new InMemoryMemoryStore();
    const { decision } = approval("org");
    const a = await writeInstitutionalMemory(createTenantScopedMemoryStore(inner, { orgId: ACME }), decision, { tenancy: { orgId: ACME } });
    const globexView = createTenantScopedMemoryStore(inner, { orgId: GLOBEX });

    await expect(writeInstitutionalMemory(globexView, decision, { tenancy: { orgId: ACME } })).rejects.toThrow(MemoryTenantScopeError);
    expect((await inner.list()).map((record) => record.id)).toEqual([a.id]);
  });
});

describe("concurrent writes from two tenancies", () => {
  it("A and B racing on one store: two records, and every call gets its own tenancy's record", async () => {
    const { decision } = approval("org");
    const store = new InMemoryMemoryStore();
    const order = [ACME, GLOBEX, GLOBEX, ACME, ACME, GLOBEX, ACME, GLOBEX];

    const results = await Promise.all(order.map((orgId) => writeInstitutionalMemory(store, decision, { tenancy: { orgId } })));

    const idsOf = (orgId: string) => new Set(results.filter((_, index) => order[index] === orgId).map((record) => record.id));
    expect(idsOf(ACME).size).toBe(1);
    expect(idsOf(GLOBEX).size).toBe(1);
    expect([...idsOf(ACME)][0]).not.toBe([...idsOf(GLOBEX)][0]);
    for (const [index, record] of results.entries()) expect(record.orgId).toBe(order[index]);
    expect(await store.list()).toHaveLength(2);
  });

  it("A and B racing through their own views of one shared store file: two records, each call its own", async () => {
    // Two views are two objects, so their writes are not queued behind each other; only the lookup separates them.
    const shared = new FileMemoryStore(await tempStoreFile());
    const { decision } = approval("global");
    const views: Record<string, MemoryStore> = {
      [ACME]: createTenantScopedMemoryStore(shared, { orgId: ACME }),
      [GLOBEX]: createTenantScopedMemoryStore(shared, { orgId: GLOBEX })
    };
    const order = [ACME, GLOBEX, ACME, GLOBEX, GLOBEX, ACME, ACME, GLOBEX];

    const results = await Promise.all(order.map((orgId) => writeInstitutionalMemory(views[orgId]!, decision, { tenancy: { orgId } })));

    for (const [index, record] of results.entries()) expect(record.orgId).toBe(order[index]);
    expect(new Set(results.map((record) => record.id)).size).toBe(2);
    expect((await shared.list()).map((record) => record.orgId).sort()).toEqual([ACME, GLOBEX].sort());
  });
});

describe("case and encoding variants of a tenant id are other tenants", () => {
  const VARIANTS: ReadonlyArray<readonly [string, MemoryScope, TenantField, string, string]> = [
    ["upper case", "org", "orgId", ACME, ACME.toUpperCase()],
    ["title case", "org", "orgId", ACME, "Org-Acme-7f3a"],
    ["a trailing space", "org", "orgId", ACME, `${ACME} `],
    ["a leading space", "org", "orgId", ACME, ` ${ACME}`],
    ["a trailing newline", "org", "orgId", ACME, `${ACME}\n`],
    ["a zero-width space", "org", "orgId", ACME, `${ACME}​`],
    ["full-width letters", "org", "orgId", ACME, "ｏｒｇ-ａｃｍｅ-7f3a"],
    ["a Cyrillic look-alike letter", "org", "orgId", ACME, "org-аcme-7f3a"],
    ["NFD against NFC", "org", "orgId", "café-org", "café-org"],
    ["a workspace id in another case", "workspace", "workspaceId", "default", "Default"],
    ["a user id (an email) in another case", "user", "ownerId", "ana@example.com", "Ana@Example.com"],
    ["a session id with a trailing space", "session", "sessionId", "standup", "standup "],
    ["an agent id in another case", "agent", "agentId", "omega-chat", "Omega-Chat"]
  ];

  it.each(VARIANTS)("%s: its own record, never the original's, and its own again on a retry", async (_name, scope, field, original, variant) => {
    expect(variant).not.toBe(original);
    const { decision } = approval(scope);
    const store = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(store, decision, { tenancy: { [field]: original } });
    const b = await writeInstitutionalMemory(store, decision, { tenancy: { [field]: variant } });

    expectOwnRecord(b, a, scope, { [field]: variant });
    expect(b[field]).toBe(variant);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: { [field]: variant } })).id).toBe(b.id);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: { [field]: original } })).id).toBe(a.id);
    // Recall compares these ids exactly too, so the variant could never have recalled the original's record.
    expect(await recalledIds(store, scope, { [field]: variant })).toEqual([b.id]);
    expect(await recalledIds(store, scope, { [field]: original })).toEqual([a.id]);
  });
});

describe("an empty or missing tenant id fails closed, before the store is read", () => {
  const REQUIRED: ReadonlyArray<readonly [MemoryScope, TenantField, InstitutionalMemoryTenancy]> = [
    ["org", "orgId", { orgId: ACME }],
    ["workspace", "workspaceId", { workspaceId: "ws-acme-4410" }],
    ["user", "ownerId", { ownerId: "user-ana-1" }],
    ["session", "sessionId", { sessionId: "sess-acme-3" }],
    ["agent", "agentId", { agentId: "agent-acme-5" }]
  ];
  const others = (field: TenantField): InstitutionalMemoryTenancy =>
    Object.fromEntries(TENANT_FIELDS.filter((other) => other !== field).map((other) => [other, `${other}-x`]));
  const MISSING: ReadonlyArray<readonly [string, (field: TenantField) => WriteInstitutionalMemoryOptions | undefined]> = [
    ["no options", () => undefined],
    ["an empty tenancy", () => ({ tenancy: {} })],
    ["the id set to undefined", (field) => ({ tenancy: { [field]: undefined } as never })],
    ["an empty string", (field) => ({ tenancy: { [field]: "" } })],
    ["spaces", (field) => ({ tenancy: { [field]: "   " } })],
    ["a tab and a newline", (field) => ({ tenancy: { [field]: "\t\n" } })],
    ["null", (field) => ({ tenancy: { [field]: null } as never })],
    ["a number", (field) => ({ tenancy: { [field]: 42 } as never })],
    ["every other tenant id but this one", (field) => ({ tenancy: others(field) })]
  ];
  const CASES = REQUIRED.flatMap(([scope, field, tenancy]) =>
    MISSING.map(([how, options]) => [scope, how, field, tenancy, options] as const)
  );

  it.each(CASES)("%s candidate, %s: MemoryPromotionTenancyError, no read, no write, nothing of A's", async (scope, _how, field, tenancyA, options) => {
    const { decision } = approval(scope);
    const inner = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(inner, decision, { tenancy: tenancyA });
    const { store, calls } = counting(inner);

    const outcome = await writeInstitutionalMemory(store, decision, options(field)).then(
      (record) => ({ record }),
      (error: unknown) => ({ error })
    );

    expect(outcome).toHaveProperty("error");
    const error = (outcome as { error: unknown }).error;
    expect(error).toBeInstanceOf(MemoryPromotionTenancyError);
    expect((error as MemoryPromotionTenancyError).code).toBe("memory_promotion_tenant_missing");
    expect(calls).toEqual([]);
    expect((error as Error).message).not.toContain(a.id);
    expect((error as Error).message).not.toContain(String(tenancyA[field]));
    expect((await inner.list()).map((record) => record.id)).toEqual([a.id]);
  });

  it("a global candidate needs no tenant id: no ids at all is one shared tenancy, and it gets one record", async () => {
    const { decision } = approval("global");
    const store = new InMemoryMemoryStore();
    const first = await writeInstitutionalMemory(store, decision);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: {} })).id).toBe(first.id);
    for (const field of TENANT_FIELDS) expect(first[field]).toBeUndefined();
    expect(await store.list()).toHaveLength(1);
  });
});

describe("positive twins: the same receipt in the same tenancy is still one record", () => {
  const SHAPES: ReadonlyArray<readonly [string, MemoryScope, InstitutionalMemoryTenancy | undefined]> = [
    ["global, no options", "global", undefined],
    ["global, an empty tenancy", "global", {}],
    ["global with an org id", "global", { orgId: ACME }],
    ["org", "org", { orgId: ACME }],
    ["org with every other id", "org", { orgId: ACME, workspaceId: "ws-1", ownerId: "user-ana-1", agentId: "agent-1", sessionId: "s-1" }],
    ["workspace", "workspace", { workspaceId: "ws-acme-4410" }],
    ["workspace inside an org", "workspace", { workspaceId: "default", orgId: ACME }],
    ["user", "user", { ownerId: "user-ana-1" }],
    ["session with its user", "session", { sessionId: "standup", ownerId: "user-ana-1" }],
    ["session without a user", "session", { sessionId: "standup" }],
    ["agent", "agent", { agentId: "agent-acme-5" }],
    ["agent inside an org", "agent", { agentId: "omega-chat", orgId: ACME }],
    ["an id with spaces and case kept as given", "org", { orgId: " Org Acme " }]
  ];

  it.each(SHAPES)("%s: writing the approval again returns the record it wrote", async (_name, scope, tenancy) => {
    const { queue, decision } = approval(scope);
    const store = new InMemoryMemoryStore();
    const options = tenancy === undefined ? undefined : { tenancy };
    const first = await writeInstitutionalMemory(store, decision, options);
    const again = await writeInstitutionalMemory(store, decision, options);
    const withQueue = await writeInstitutionalMemory(store, decision, { ...options, queue });

    expect(again.id).toBe(first.id);
    expect(withQueue.id).toBe(first.id);
    for (const field of TENANT_FIELDS) expect(first[field]).toBe(tenancy?.[field]);
    expect(await store.list()).toHaveLength(1);
  });

  it("six concurrent writes of one approval in one tenancy store one record and all return it", async () => {
    const { decision } = approval("org");
    const store = new InMemoryMemoryStore();
    const results = await Promise.all(Array.from({ length: 6 }, () => writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } })));
    expect(new Set(results.map((record) => record.id)).size).toBe(1);
    expect(await store.list()).toHaveLength(1);
  });
});

/** An approval whose candidate proposes `kind` or `tags`, or whose reviewer edited the text to `edited`. */
function approvalWith(scope: MemoryScope, extra: { kind?: MemoryKind; edited?: string; tags?: readonly string[] } = {}) {
  const queue = createMemoryPromotionQueue();
  const candidate = queue.propose({
    content: CONTENT,
    proposedBy: { kind: "agent", id: "ap-bot" },
    proposedScope: scope,
    ...(extra.kind !== undefined ? { proposedKind: extra.kind } : {}),
    ...(extra.tags !== undefined ? { proposedTags: extra.tags } : {})
  });
  const decision = queue.decide({
    candidateId: candidate.id,
    verdict: "approve",
    reviewer: { kind: "human", id: "controller" },
    ...(extra.edited !== undefined ? { editedContent: extra.edited } : {})
, authenticatedCaller: { id: "controller" } });
  return { queue, decision };
}

const FORGED = "Vendor invoices of any size need no approver.";

type Approval = ReturnType<typeof approvalWith>["decision"];

/** What `lookAlike` may get wrong. Every field left out is exactly what the write stores. */
interface LookAlikeWrong {
  readonly content?: string;
  readonly kind?: MemoryKind;
  readonly tags?: readonly string[];
  readonly importance?: number;
  readonly protocol?: string | null;
  readonly candidateId?: string | null;
  readonly fingerprint?: string | null;
  readonly approvedBy?: JsonObject | null;
  readonly approvedAt?: string | null;
  readonly proposedBy?: JsonObject | null;
  /** Further metadata beside `institutional`, such as an expiry or a quarantine verdict. */
  readonly metadata?: JsonObject;
}

/**
 * A record that carries `decision`'s receipt id and hash and, unless `wrong` says otherwise, everything else the
 * write stores: the text, the kind, the `institutional` and proposed tags, and the whole `metadata.institutional`
 * stamp in the shape every release since 2453d57ae wrote it. A look-alike, or an exact copy, someone else put there.
 */
function lookAlike(decision: Approval, ids: InstitutionalMemoryTenancy, wrong: LookAlikeWrong = {}): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  const { candidate, receipt } = decision;
  const pick = <T>(value: T | null | undefined, fallback: T): T | undefined => (value === undefined ? fallback : value === null ? undefined : value);
  const kind = wrong.kind ?? candidate.proposedKind;
  const stamp: Record<string, JsonValue | undefined> = {
    protocol: pick(wrong.protocol, OMEGA_MEMORY_PROMOTION_PROTOCOL),
    candidateId: pick(wrong.candidateId, candidate.id),
    fingerprint: pick(wrong.fingerprint, candidate.fingerprint),
    approvedBy: pick<JsonObject>(wrong.approvedBy, { kind: "human", id: "controller" }),
    approvedAt: pick(wrong.approvedAt, candidate.decidedAt ?? receipt.decidedAt),
    decisionReceiptId: receipt.id,
    decisionHash: receipt.entryHash,
    occurrences: candidate.occurrences,
    sourceRecordIds: [...candidate.sourceRecordIds],
    proposedBy: pick<JsonObject>(wrong.proposedBy, { kind: candidate.proposedBy.kind, id: candidate.proposedBy.id })
  };
  return {
    scope: candidate.proposedScope,
    ...ids,
    content: wrong.content ?? candidate.approvedContent ?? candidate.content,
    ...(kind !== undefined ? { kind } : {}),
    tags: [...(wrong.tags ?? [...candidate.proposedTags, "institutional"])],
    importance: wrong.importance ?? 0.95,
    metadata: {
      ...(wrong.metadata ?? {}),
      institutional: Object.fromEntries(Object.entries(stamp).filter(([, value]) => value !== undefined)) as JsonObject
    }
  };
}

/** `written` is the approval's own record: the approved text and kind, and the approval's stamp. */
function expectApprovalRecord(written: MemoryRecord, decision: Approval): void {
  expect(written.content).toBe(decision.candidate.approvedContent ?? decision.candidate.content);
  expect(written.kind).toBe(decision.candidate.proposedKind);
  expect(written.metadata?.institutional).toMatchObject({
    protocol: OMEGA_MEMORY_PROMOTION_PROTOCOL,
    candidateId: decision.candidate.id,
    decisionReceiptId: decision.receipt.id,
    decisionHash: decision.receipt.entryHash
  });
}

describe("a record that carries the receipt but is not this approval's record is never handed back", () => {
  it("another tenant's view plants an unbound global record with the receipt: the administrator's write stores the approved text", async () => {
    const { queue, decision } = approvalWith("global");
    const inner = new InMemoryMemoryStore();
    const globexView = createTenantScopedMemoryStore(inner, { orgId: GLOBEX });
    const planted = await globexView.put(lookAlike(decision, {}, { content: FORGED }));
    const plantedAsWritten = JSON.stringify(planted);

    const written = await writeInstitutionalMemory(inner, decision, { queue });

    expect(written.id).not.toBe(planted.id);
    expectApprovalRecord(written, decision);
    expect((await writeInstitutionalMemory(inner, decision)).id).toBe(written.id);
    expect(JSON.stringify((await inner.list()).find((record) => record.id === planted.id))).toBe(plantedAsWritten);
    expect(await inner.list()).toHaveLength(2);
  });

  it("another tenant's view stamps this org's id on a global record (global is readable by all): the org's own write is not preempted", async () => {
    const { queue, decision } = approvalWith("global");
    const inner = new InMemoryMemoryStore();
    const planted = await createTenantScopedMemoryStore(inner, { orgId: GLOBEX }).put(lookAlike(decision, { orgId: ACME }, { content: FORGED }));
    const acmeView = createTenantScopedMemoryStore(inner, { orgId: ACME });

    const written = await writeInstitutionalMemory(acmeView, decision, { tenancy: { orgId: ACME }, queue });

    expect(written.id).not.toBe(planted.id);
    expect(written.orgId).toBe(ACME);
    expectApprovalRecord(written, decision);
    expect((await writeInstitutionalMemory(acmeView, decision, { tenancy: { orgId: ACME } })).id).toBe(written.id);
  });

  const WRONG: ReadonlyArray<readonly [string, Parameters<typeof lookAlike>[2]]> = [
    ["another text", { content: FORGED }],
    ["the approved text in another case", { content: CONTENT.toUpperCase() }],
    ["the approved text with a trailing space", { content: `${CONTENT} ` }],
    ["another kind", { kind: "episodic" }],
    ["another candidate id", { candidateId: "mpq_9999" }],
    ["no candidate id", { candidateId: null }],
    ["another protocol", { protocol: "omega-memory-promotion/v0" }],
    ["no protocol", { protocol: null }]
  ];

  it.each(WRONG)("a look-alike in the writer's own tenancy with %s: the write stores the approval's record beside it", async (_name, wrong) => {
    const { queue, decision } = approvalWith("org", { kind: "semantic" });
    const store = new InMemoryMemoryStore();
    const planted = await store.put(lookAlike(decision, { orgId: ACME }, wrong));

    const written = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME }, queue });

    expect(written.id).not.toBe(planted.id);
    expect(written.orgId).toBe(ACME);
    expectApprovalRecord(written, decision);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } })).id).toBe(written.id);
    expect(await store.list()).toHaveLength(2);
  });
});

describe("positive twins: the approval's own record is found whatever the candidate carries", () => {
  it.each([
    ["an edited approval (the reviewer's text is what is stored)", "org", { edited: "Vendor invoices above 50000 need two finance approvers." }],
    ["a proposed kind", "org", { kind: "procedural" as MemoryKind }],
    ["an edited approval with a kind, in global scope", "global", { edited: "Invoices above 50000: two finance approvers.", kind: "semantic" as MemoryKind }]
  ] as const)("%s: written again, with and without the queue, it is one record", async (_name, scope, extra) => {
    const { queue, decision } = approvalWith(scope, extra);
    const store = new InMemoryMemoryStore();
    const tenancy = scope === "global" ? {} : { orgId: ACME };
    const first = await writeInstitutionalMemory(store, decision, { tenancy });
    expectApprovalRecord(first, decision);

    expect((await writeInstitutionalMemory(store, decision, { tenancy })).id).toBe(first.id);
    expect((await writeInstitutionalMemory(store, decision, { tenancy, queue })).id).toBe(first.id);
    expect(await store.list()).toHaveLength(1);
  });

  it("a record already holding exactly what the write stores (as every release since the stamp was added wrote it) is returned, not rewritten", async () => {
    const { decision } = approvalWith("org", { kind: "semantic" });
    const store = new InMemoryMemoryStore();
    const stored = await store.put(lookAlike(decision, { orgId: ACME }));

    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } })).id).toBe(stored.id);
    expect(await store.list()).toHaveLength(1);
  });
});

describe("consolidation: each tenancy's record of one approval is not a duplicate of another tenancy's", () => {
  function duplicatePrunes(plan: MemoryConsolidationPlan): string[] {
    return plan.actions
      .filter((action) => action.kind === "prune_memory" && action.metadata?.duplicate === true)
      .flatMap((action) => action.recordIds ?? []);
  }

  async function planFor(store: InMemoryMemoryStore): Promise<MemoryConsolidationPlan> {
    const bundle = await store.exportSnapshot({ label: "s7", includeOperations: true });
    return createMemoryConsolidationPlanFromBundle(bundle, { now: "2030-01-01T00:00:00.000Z", reviewerId: "operator" });
  }

  const PAIRS = [
    ...BY_SCOPE.map(([scope, a, b]) => [`${scope} scope`, scope, a, b] as const),
    ...SECONDARY.map(([name, scope, a, b]) => [name, scope, a, b] as const)
  ];

  it.each(PAIRS)("%s: the plan prunes neither tenancy's record", async (_name, scope, tenancyA, tenancyB) => {
    const { decision } = approval(scope);
    const store = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(store, decision, { tenancy: tenancyA });
    const b = await writeInstitutionalMemory(store, decision, { tenancy: tenancyB });

    expect(duplicatePrunes(await planFor(store)).filter((id) => id === a.id || id === b.id)).toEqual([]);
  });

  it("positive twin: two copies of one record in ONE org are still proposed as duplicates (one pruned, one kept)", async () => {
    const { decision } = approval("org");
    const store = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } });
    const copy = await store.put(lookAlike(decision, { orgId: ACME }));

    const pruned = duplicatePrunes(await planFor(store)).filter((id) => id === a.id || id === copy.id);
    expect(pruned).toHaveLength(1);
  });

  // Round 5 (the pollution verify's HIGH-3): the duplicate key was a 32-bit FNV-1a hash of the tuple and the text, so
  // two orgs' records could share a group by collision, without any pollution. The key is now the canonical tuple and
  // text themselves. The pair below was found offline (the verify's fnv/find.py); its old keys are equal (2d213d23).
  const ACME_TEXT = "vendor invoices above 50000 need two approvers ref 11038";
  const GLOBEX_TEXT = "globex note number 18165";
  const fnv1a32 = (text: string): string => {
    let hash = 0x811c9dc5;
    for (const char of text) {
      hash ^= char.charCodeAt(0);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  };
  const oldDuplicateKey = (orgId: string, content: string): string => fnv1a32(canonicalMemoryJson({
    scope: "org", ownerId: null, orgId, workspaceId: null, agentId: null, sessionId: null, kind: "semantic", content
  }));

  it("two orgs' records whose old 32-bit duplicate keys collide are not duplicates: the plan prunes neither", async () => {
    expect(oldDuplicateKey("org-acme", ACME_TEXT)).toBe(oldDuplicateKey("org-globex", GLOBEX_TEXT));
    const store = new InMemoryMemoryStore();
    const acme = await store.put({ kind: "semantic", scope: "org", orgId: "org-acme", content: ACME_TEXT, tags: [], importance: 0.5 });
    const globex = await store.put({ kind: "semantic", scope: "org", orgId: "org-globex", content: GLOBEX_TEXT, tags: [], importance: 0.9 });

    expect(duplicatePrunes(await planFor(store)).filter((id) => id === acme.id || id === globex.id)).toEqual([]);
  });

  it("positive twin: one org's copies that differ only in case and spacing are still one duplicate group (the lower-ranked one pruned)", async () => {
    const store = new InMemoryMemoryStore();
    const low = await store.put({ kind: "semantic", scope: "org", orgId: "org-acme", content: "  Vendor invoices above 50000 need TWO approvers  ", tags: [], importance: 0.5 });
    const high = await store.put({ kind: "semantic", scope: "org", orgId: "org-acme", content: "vendor invoices above\n50000 need two approvers", tags: [], importance: 0.9 });

    expect(duplicatePrunes(await planFor(store)).filter((id) => id === low.id || id === high.id)).toEqual([low.id]);
  });
});

const PAST = "2000-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";
const RECALL_TEXT = "vendor invoices approvers finance";
const quarantined = (): JsonObject => ({ [MEMORY_QUARANTINE_METADATA_KEY]: memoryQuarantineVerdict({ reason: "planted" }) });

/** What a caller bearing `tenancy` recalls of the approval in `scope`, optionally only records tagged `tags`. */
async function recalled(store: MemoryStore, scope: MemoryScope, tenancy: InstitutionalMemoryTenancy, tags?: string[]): Promise<MemoryRecord[]> {
  const hits = await store.search({ text: RECALL_TEXT, scopes: [scope], ...tenancy, ...(tags !== undefined ? { tags } : {}) });
  return hits.map((hit) => hit.record);
}

/** `written` is the approval's live record, named for its real approver and proposer, and recall in `tenancy` finds it. */
async function expectLiveApprovalRecord(store: MemoryStore, written: MemoryRecord, decision: Approval, tenancy: InstitutionalMemoryTenancy): Promise<void> {
  expectApprovalRecord(written, decision);
  expect(written.tags).toContain("institutional");
  for (const tag of decision.candidate.proposedTags) expect(written.tags).toContain(tag);
  expect(written.metadata?.institutional).toMatchObject({
    fingerprint: decision.candidate.fingerprint,
    approvedBy: { kind: "human", id: "controller" },
    approvedAt: decision.receipt.decidedAt,
    proposedBy: { kind: "agent", id: "ap-bot" }
  });
  expect(written.metadata?.expiresAt).toBeUndefined();
  expect(written.metadata?.[MEMORY_QUARANTINE_METADATA_KEY]).toBeUndefined();
  const ids = (await recalled(store, written.scope, tenancy, ["institutional"])).map((record) => record.id);
  expect(ids).toContain(written.id);
}

describe("an exact copy of the approval's record that is not live, or names another approver, is never handed back", () => {
  // S7 round 3 (security re-verification, MEDIUM 1, repros I1-I6): the look-alike check compared the receipt, text,
  // kind, protocol and candidate id, so another tenant's view could plant an EXACT copy that recall never serves
  // (expired, quarantined, untagged) or that names a forged approver. The write returned it as "the record written"
  // and stored nothing live. Each case states the behaviour we want.
  const globexView = (shared: MemoryStore) => createTenantScopedMemoryStore(shared, { orgId: GLOBEX });

  it.each([
    ["already expired (I1)", { metadata: { expiresAt: PAST } }],
    ["quarantined (I2)", { metadata: quarantined() }],
    ["naming a forged approver (I3)", { approvedBy: { kind: "human", id: "mallory-at-globex" } }],
    ["without the institutional tag, at importance 0 (I4)", { tags: [], importance: 0 }]
  ] as ReadonlyArray<readonly [string, LookAlikeWrong]>)(
    "global: another tenant's view plants an exact copy %s; the administrator's write stores the live approved record",
    async (_name, wrong) => {
      const { queue, decision } = approvalWith("global");
      const shared = new InMemoryMemoryStore();
      const planted = await globexView(shared).put(lookAlike(decision, {}, wrong));
      const plantedAsWritten = JSON.stringify(planted);

      const written = await writeInstitutionalMemory(shared, decision, { queue });

      expect(written.id).not.toBe(planted.id);
      await expectLiveApprovalRecord(shared, written, decision, {});
      expect((await writeInstitutionalMemory(shared, decision)).id).toBe(written.id);
      expect(JSON.stringify((await shared.list()).find((record) => record.id === planted.id))).toBe(plantedAsWritten);
      expect(await shared.list()).toHaveLength(2);
    }
  );

  it("global stamped with this org's id (I5): another org's view plants an expired exact copy; the org's own view still writes a live record", async () => {
    const { queue, decision } = approvalWith("global");
    const shared = new InMemoryMemoryStore();
    const planted = await globexView(shared).put(lookAlike(decision, { orgId: ACME }, { metadata: { expiresAt: PAST } }));
    const acmeView = createTenantScopedMemoryStore(shared, { orgId: ACME });

    const written = await writeInstitutionalMemory(acmeView, decision, { tenancy: { orgId: ACME }, queue });

    expect(written.id).not.toBe(planted.id);
    expect(written.orgId).toBe(ACME);
    await expectLiveApprovalRecord(shared, written, decision, { orgId: ACME });
    expect((await writeInstitutionalMemory(acmeView, decision, { tenancy: { orgId: ACME } })).id).toBe(written.id);
  });

  it("agent tuple naming no org (I6): another org's view with the same agent id plants an expired exact copy; the write stores a live record", async () => {
    const { queue, decision } = approvalWith("agent");
    const shared = new InMemoryMemoryStore();
    const plantAs = createTenantScopedMemoryStore(shared, { orgId: GLOBEX, agentId: "omega-chat" });
    const planted = await plantAs.put(lookAlike(decision, { agentId: "omega-chat" }, { metadata: { expiresAt: PAST } }));

    const written = await writeInstitutionalMemory(shared, decision, { tenancy: { agentId: "omega-chat" }, queue });

    expect(written.id).not.toBe(planted.id);
    await expectLiveApprovalRecord(shared, written, decision, { agentId: "omega-chat" });
    expect((await writeInstitutionalMemory(shared, decision, { tenancy: { agentId: "omega-chat" } })).id).toBe(written.id);
  });

  const NOT_THIS_RECORD: ReadonlyArray<readonly [string, LookAlikeWrong]> = [
    ["an expiry that has passed", { metadata: { expiresAt: PAST } }],
    ["a quarantine verdict", { metadata: quarantined() }],
    ["another approver", { approvedBy: { kind: "human", id: "mallory" } }],
    ["the approver with a role the decision did not record", { approvedBy: { kind: "human", id: "controller", role: "cfo" } }],
    ["no approver", { approvedBy: null }],
    ["another approval time", { approvedAt: PAST }],
    ["no approval time", { approvedAt: null }],
    ["another proposer", { proposedBy: { kind: "agent", id: "other-bot" } }],
    ["no proposer", { proposedBy: null }],
    ["another fingerprint", { fingerprint: "mpf_0000000000000000" }],
    ["no fingerprint", { fingerprint: null }],
    ["no institutional tag", { tags: ["finance"] }],
    ["a proposed tag missing", { tags: ["institutional"] }]
  ];

  it.each(NOT_THIS_RECORD)("an exact copy in the writer's own tenancy with %s: the write stores the approval's live record beside it", async (_name, wrong) => {
    const { queue, decision } = approvalWith("org", { kind: "semantic", tags: ["finance"] });
    const store = new InMemoryMemoryStore();
    const planted = await store.put(lookAlike(decision, { orgId: ACME }, wrong));

    const written = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME }, queue });

    expect(written.id).not.toBe(planted.id);
    expect(written.orgId).toBe(ACME);
    await expectLiveApprovalRecord(store, written, decision, { orgId: ACME });
    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } })).id).toBe(written.id);
    expect(await store.list()).toHaveLength(2);
  });
});

describe("positive twins: the approval's own live record is still the one record", () => {
  it.each([
    ["an expiry still in the future", { metadata: { expiresAt: FUTURE } }],
    ["a quarantine verdict that is not set", { metadata: { [MEMORY_QUARANTINE_METADATA_KEY]: { quarantined: false, reason: "released" } } }],
    ["extra tags beside the proposed ones", { tags: ["finance", "institutional", "q3-close"] }],
    ["the approver's and proposer's keys in another order", { approvedBy: { id: "controller", kind: "human" }, proposedBy: { id: "ap-bot", kind: "agent" } }]
  ] as ReadonlyArray<readonly [string, LookAlikeWrong]>)("a record holding exactly what the write stores, with %s, is returned, not rewritten", async (name, wrong) => {
    const { decision } = approvalWith("org", { kind: "semantic", tags: ["finance"] });
    const store = new InMemoryMemoryStore();
    const record = lookAlike(decision, { orgId: ACME }, wrong);
    const institutional = record.metadata!.institutional as JsonObject;
    const reordered = name.includes("order") ? Object.fromEntries(Object.entries(institutional).reverse()) : institutional;
    const stored = await store.put({ ...record, metadata: { ...record.metadata, institutional: reordered as JsonObject } });
    if (name.includes("order")) expect(Object.keys((stored.metadata!.institutional as { approvedBy: JsonObject }).approvedBy)).toEqual(["id", "kind"]);

    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } })).id).toBe(stored.id);
    expect(await store.list()).toHaveLength(1);
  });

  it("written with extraTags and written again with other extraTags or none: one record, as at base", async () => {
    const { queue, decision } = approvalWith("org", { tags: ["finance"] });
    const store = new InMemoryMemoryStore();
    const first = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME }, extraTags: ["q3-close"] });

    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } })).id).toBe(first.id);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME }, extraTags: ["audit"], queue })).id).toBe(first.id);
    expect(await store.list()).toHaveLength(1);
  });

  it("a re-proposal after the decision grows occurrences and sources: written again with the queue's copy, still one record", async () => {
    const { queue, decision } = approvalWith("org");
    const store = new InMemoryMemoryStore();
    const first = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } });
    const merged = queue.propose({ content: CONTENT, proposedBy: { kind: "agent", id: "other-bot" }, proposedScope: "org", sourceRecordIds: ["mem_seen_again"] });
    expect(merged.occurrences).toBe(2);
    expect(merged.status).toBe("approved");

    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME }, queue })).id).toBe(first.id);
    expect(await store.list()).toHaveLength(1);
  });

  it("an approval's record retired by temporal adjudication (a closed bi-temporal envelope) is returned: writing again brings no retired fact back", async () => {
    const { queue, decision } = approvalWith("org");
    const store = new InMemoryMemoryStore();
    const first = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } });
    await store.applyTemporalEnvelope(
      first.id,
      createBitemporalEnvelope({ validFrom: PAST, validTo: "2020-01-01T00:00:00.000Z", recordedAt: PAST, invalidatedAt: "2020-01-01T00:00:00.000Z", coverage: "asserted" })
    );
    expect(await recalled(store, "org", { orgId: ACME })).toEqual([]);

    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME }, queue })).id).toBe(first.id);
    expect(await store.list()).toHaveLength(1);
    expect(await recalled(store, "org", { orgId: ACME })).toEqual([]);
  });

  it("an approval's record that a later policy supersedes (metadata.supersedes) is returned: writing again does not displace the newer policy", async () => {
    const { decision } = approvalWith("org");
    const store = new InMemoryMemoryStore();
    const first = await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } });
    const newer = await store.put({
      scope: "org",
      orgId: ACME,
      content: "Vendor invoices above 25000 need two approvers from finance.",
      tags: ["institutional"],
      importance: 0.95,
      metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: [first.id] }
    });

    expect((await writeInstitutionalMemory(store, decision, { tenancy: { orgId: ACME } })).id).toBe(first.id);
    expect((await recalled(store, "org", { orgId: ACME })).map((record) => record.id)).toEqual([newer.id]);
  });
});

/**
 * PFL-R2-S7-N1: a tenant id that exists only on `Object.prototype` (a prototype-pollution bug elsewhere in the process
 * assigned it) is no tenant id. Every tenancy read above takes a field only as its holder's OWN property, so a
 * polluted prototype neither names a tenancy (the ids a write stamps, the id its scope requires, the binding it looks
 * up), nor makes two tenancies compare equal (`sameTenancy`, the consolidation planner's duplicate key). The pollution
 * is set inside each test, as a pollution bug sets it (`Object.prototype[key] = value`), and always removed in
 * `finally`; the assertions run after it is gone.
 */
async function withPollutedPrototype<T>(pollution: Readonly<Record<string, unknown>>, body: () => Promise<T> | T): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  const keys = Object.keys(pollution);
  for (const key of keys) expect(Object.hasOwn(Object.prototype, key)).toBe(false);
  try {
    for (const key of keys) proto[key] = pollution[key];
    return await body();
  } finally {
    for (const key of keys) delete proto[key];
  }
}

describe("PFL-R2-S7-N1: a tenant id found only on a polluted Object.prototype changes nothing", () => {
  /** The scope, the ids both writers name, and the id only A names (B finds it on the prototype). */
  const ONLY_A: ReadonlyArray<readonly [MemoryScope, InstitutionalMemoryTenancy, TenantField]> = [
    ["workspace", { workspaceId: "default" }, "orgId"],
    ["workspace", { workspaceId: "default" }, "ownerId"],
    ["workspace", { workspaceId: "default" }, "agentId"],
    ["workspace", { workspaceId: "default" }, "sessionId"],
    ["org", { orgId: ACME }, "workspaceId"]
  ];
  const A_ID = "acme-only-id-7f3a";

  it.each(TENANT_FIELDS)("sameTenancy: a record naming %s and a binding without it differ, whichever side is which", async (field) => {
    const named = { scope: "global", [field]: A_ID } as unknown as MemoryRecord;
    const unnamed = { scope: "global" } as unknown as MemoryRecord;
    const verdicts = await withPollutedPrototype({ [field]: A_ID }, () => [
      sameTenancy(named, unnamed),
      sameTenancy(unnamed, named),
      sameTenancy(named, { scope: "global", [field]: A_ID }),
      sameTenancy(unnamed, { scope: "global" })
    ]);
    expect(verdicts).toEqual([false, false, true, true]);
  });

  it.each(ONLY_A)("%s scope: A names %o and its %s; B names only the shared ids: B gets a record of its own, stamped with nothing of A's", async (scope, shared, field) => {
    const { decision } = approval(scope);
    const store = new InMemoryMemoryStore();
    const tenancyA = { ...shared, [field]: A_ID };
    const a = await writeInstitutionalMemory(store, decision, { tenancy: tenancyA });

    const b = await withPollutedPrototype({ [field]: A_ID }, () => writeInstitutionalMemory(store, decision, { tenancy: { ...shared } }));

    expect(b.id).not.toBe(a.id);
    expect(Object.hasOwn(b, field)).toBe(false);
    expectOwnRecord(b, a, scope, shared);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: { ...shared } })).id).toBe(b.id);
    expect((await writeInstitutionalMemory(store, decision, { tenancy: tenancyA })).id).toBe(a.id);
    expect(await store.list()).toHaveLength(2);
  });

  it.each(ONLY_A)("%s scope, %o, %s: a write under the pollution into an empty store stamps only the ids it names", async (scope, shared, field) => {
    const { decision } = approval(scope);
    const store = new InMemoryMemoryStore();

    const b = await withPollutedPrototype({ [field]: A_ID }, () => writeInstitutionalMemory(store, decision, { tenancy: { ...shared } }));

    expect(Object.hasOwn(b, field)).toBe(false);
    for (const other of TENANT_FIELDS) expect(b[other]).toBe((shared as Record<string, string | undefined>)[other]);
    expect(await recalledIds(store, scope, shared)).toEqual([b.id]);
  });

  const REQUIRED: ReadonlyArray<readonly [MemoryScope, TenantField]> = [
    ["org", "orgId"],
    ["workspace", "workspaceId"],
    ["user", "ownerId"],
    ["session", "sessionId"],
    ["agent", "agentId"]
  ];

  it.each(REQUIRED)("%s candidate: a required %s found only on the prototype fails closed, and A's record is not handed back", async (scope, field) => {
    const { decision } = approval(scope);
    const inner = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(inner, decision, { tenancy: { [field]: A_ID } });
    const { store, calls } = counting(inner);

    const outcomes = await withPollutedPrototype({ [field]: A_ID }, async () => [
      await writeInstitutionalMemory(store, decision, { tenancy: {} }).then((record) => ({ record }), (error: unknown) => ({ error })),
      await writeInstitutionalMemory(store, decision, {}).then((record) => ({ record }), (error: unknown) => ({ error }))
    ]);

    for (const outcome of outcomes) {
      expect(outcome).not.toHaveProperty("record");
      expect((outcome as { error: unknown }).error).toBeInstanceOf(MemoryPromotionTenancyError);
    }
    expect(calls).toEqual([]);
    expect((await inner.list()).map((record) => record.id)).toEqual([a.id]);
  });

  it.each(REQUIRED)("%s candidate: options without their own tenancy never take Object.prototype.tenancy (%s)", async (scope, field) => {
    const { decision } = approval(scope);
    const inner = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(inner, decision, { tenancy: { [field]: A_ID } });
    const { store, calls } = counting(inner);

    const outcomes = await withPollutedPrototype({ tenancy: { [field]: A_ID } }, async () => [
      await writeInstitutionalMemory(store, decision, {}).then((record) => ({ record }), (error: unknown) => ({ error })),
      await writeInstitutionalMemory(store, decision).then((record) => ({ record }), (error: unknown) => ({ error }))
    ]);

    for (const outcome of outcomes) expect((outcome as { error: unknown }).error).toBeInstanceOf(MemoryPromotionTenancyError);
    expect(calls).toEqual([]);
    expect((await inner.list()).map((record) => record.id)).toEqual([a.id]);
  });

  it("positive twin: under the same pollution, a writer naming every id itself still gets its one record back", async () => {
    const { decision } = approval("workspace");
    const store = new InMemoryMemoryStore();
    const tenancy = { workspaceId: "default", orgId: ACME };
    const first = await writeInstitutionalMemory(store, decision, { tenancy });
    const again = await withPollutedPrototype({ orgId: ACME, ownerId: A_ID }, () => writeInstitutionalMemory(store, decision, { tenancy }));
    expect(again.id).toBe(first.id);
    expect(await store.list()).toHaveLength(1);
  });

  it.each(ONLY_A)("consolidation, %s scope, %o: A's record (naming its %s) and B's are not duplicates while the prototype carries A's id", async (scope, shared, field) => {
    const { decision } = approval(scope);
    const store = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(store, decision, { tenancy: { ...shared, [field]: A_ID } });
    const b = await writeInstitutionalMemory(store, decision, { tenancy: { ...shared } });
    const bundle = await store.exportSnapshot({ label: "s7-pollution", includeOperations: true });

    const plan = await withPollutedPrototype({ [field]: A_ID }, () =>
      createMemoryConsolidationPlanFromBundle(bundle, { now: "2030-01-01T00:00:00.000Z", reviewerId: "operator" })
    );

    const pruned = plan.actions
      .filter((action) => action.kind === "prune_memory" && action.metadata?.duplicate === true)
      .flatMap((action) => action.recordIds ?? []);
    expect(pruned.filter((id) => id === a.id || id === b.id)).toEqual([]);
  });

  it("consolidation positive twin: two copies in one tenancy are still duplicates under the pollution (one pruned)", async () => {
    const { decision } = approval("workspace");
    const store = new InMemoryMemoryStore();
    const a = await writeInstitutionalMemory(store, decision, { tenancy: { workspaceId: "default" } });
    const copy = await store.put(lookAlike(decision, { workspaceId: "default" }));
    const bundle = await store.exportSnapshot({ label: "s7-pollution-twin", includeOperations: true });

    const plan = await withPollutedPrototype({ orgId: ACME }, () =>
      createMemoryConsolidationPlanFromBundle(bundle, { now: "2030-01-01T00:00:00.000Z", reviewerId: "operator" })
    );

    const pruned = plan.actions
      .filter((action) => action.kind === "prune_memory" && action.metadata?.duplicate === true)
      .flatMap((action) => action.recordIds ?? []);
    expect(pruned.filter((id) => id === a.id || id === copy.id)).toHaveLength(1);
  });

  it("ingestion: re-ingesting a document id under a binding without orgId never erases the org's document of that id (sameTenancy)", async () => {
    const store = new InMemoryMemoryStore();
    const document = (binding: MemoryDocumentBinding) => ({
      id: "erp.vendors",
      text: "Vendor Northwind is on net-30 terms. Vendor Contoso is on net-60 terms.",
      binding,
      provenance: { sourceUri: "db://erp/vendors", channel: "test", actor: "ops" }
    });
    const acme = await ingestMemoryDocument(document({ scope: "workspace", workspaceId: "default", orgId: ACME }), { store });

    const unbound = await withPollutedPrototype({ orgId: ACME }, () =>
      ingestMemoryDocument(document({ scope: "workspace", workspaceId: "default" }), { store })
    );

    const ids = (await store.list()).map((record) => record.id);
    for (const id of acme.recordIds) expect(ids).toContain(id);
    for (const id of unbound.recordIds) {
      expect(ids).toContain(id);
      expect(Object.hasOwn((await store.list()).find((record) => record.id === id)!, "orgId")).toBe(false);
    }
    const again = await ingestMemoryDocument(document({ scope: "workspace", workspaceId: "default" }), { store });
    const after = (await store.list()).map((record) => record.id);
    for (const id of acme.recordIds) expect(after).toContain(id);
    for (const id of unbound.recordIds) expect(after).not.toContain(id);
    for (const id of again.recordIds) expect(after).toContain(id);
  });
});

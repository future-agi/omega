/**
 * cap:350 — `list()` and `delete()` on a raw store apply no tenant rule. The tenant-scoped view applies
 * the recall rule to every method: tenant B cannot list, delete, search or write tenant A's records.
 *
 * Every case runs over three stores (in-memory, file, and the SQLite backend driver), and a tenancy sweep
 * holds `list()` to the same admission rule `search()` uses, with a canary world proving the sweep can see
 * a leak at all.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { runInNewContext } from "node:vm";
import { afterAll, describe, expect, it } from "vitest";
import { memoryDeletionReceiptToJson, verifiablyDeleteMemory } from "./memory-deletion.js";
import { isMemoryConnector } from "./stores/memory.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MEMORY_SUPERSEDES_METADATA_KEY,
  MemoryTenantScopeError,
  SqliteVectorMemoryStore,
  TrajectDbMemoryStore,
  admittedMemoryRecords,
  createTenantScopedMemoryStore,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScope,
  type MemoryScopeIdentity,
  type MemoryStore
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-tenant-view-"));
  dirs.push(dir);
  return dir;
}

/** How to open a second instance over a store's own files; the in-memory store has none, so it is its own. */
const reopeners = new WeakMap<MemoryStore, () => Promise<MemoryStore>>();
const reopen = async (store: MemoryStore): Promise<MemoryStore> => (reopeners.get(store) ?? (async () => store))();
const opened = (store: MemoryStore, again: () => Promise<MemoryStore>): MemoryStore => {
  reopeners.set(store, again);
  return store;
};

const factories: ReadonlyArray<{ readonly name: string; readonly create: () => Promise<MemoryStore> }> = [
  { name: "in-memory", create: async () => new InMemoryMemoryStore() },
  {
    name: "file",
    create: async () => {
      const file = path.join(await scratchDir(), "memory.json");
      return opened(new FileMemoryStore(file), async () => new FileMemoryStore(file));
    }
  },
  {
    name: "sqlite-vector",
    create: async () => {
      const file = path.join(await scratchDir(), "memory.db");
      const open = () => SqliteVectorMemoryStore.open(file, { embedder: null, lexical: null });
      return opened(await open(), open);
    }
  },
  {
    name: "trajectdb",
    create: async () => {
      const folder = path.join(await scratchDir(), "memory.tedge");
      const open = () => TrajectDbMemoryStore.open(folder, { embedder: null, lexical: null });
      return opened(await open(), open);
    }
  }
];

const ALL_SCOPES: readonly MemoryScope[] = ["global", "org", "workspace", "agent", "user", "session"];

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

// Every workspace here is in one organization, which a delete names (S4b: an identity naming a workspace, owner, agent
// or session but no organization may delete nothing, and a record that names no organization is no identity's own).
const ORG = "org-1";
const workspaceFact = (workspaceId: string, content: string): RecordInput =>
  ({ scope: "workspace", orgId: ORG, workspaceId, content, tags: [], importance: 0.5 });

interface Tenant {
  readonly identity: MemoryScopeIdentity;
  readonly secret: string;
}
const ALPHA: Tenant = {
  identity: { orgId: "org-alpha", workspaceId: "ws-alpha", agentId: "agent-alpha", ownerId: "alice", sessionId: "s-alpha" },
  secret: "ALPHASECRET"
};
const BETA: Tenant = {
  identity: { orgId: "org-beta", workspaceId: "ws-beta", agentId: "agent-beta", ownerId: "bob", sessionId: "s-beta" },
  secret: "BETASECRET"
};

/** One tenant's records in every tenant-bound scope, BOUND to `bind` — binding to the wrong tenant is the canary. */
function tenantRecords(tenant: Tenant, bind: Tenant): RecordInput[] {
  const id = bind.identity;
  const base = { tags: [], importance: 0.5 };
  return [
    { ...base, scope: "org", orgId: id.orgId!, content: `${tenant.secret} org note` },
    { ...base, scope: "workspace", workspaceId: id.workspaceId!, content: `${tenant.secret} workspace note` },
    { ...base, scope: "agent", agentId: id.agentId!, workspaceId: id.workspaceId!, content: `${tenant.secret} agent note` },
    { ...base, scope: "user", ownerId: id.ownerId!, workspaceId: id.workspaceId!, content: `${tenant.secret} user note` },
    { ...base, scope: "session", sessionId: id.sessionId!, ownerId: id.ownerId!, content: `${tenant.secret} session note` }
  ];
}

async function seed(store: MemoryStore, inputs: readonly RecordInput[]): Promise<MemoryRecord[]> {
  const saved: MemoryRecord[] = [];
  for (const input of inputs) saved.push(await store.put(input));
  await store.put({ scope: "global", content: "shared invoices are in USD", tags: [], importance: 0.5 });
  return saved;
}

describe.each(factories)("createTenantScopedMemoryStore over the $name store", ({ create }) => {
  async function twoTenants() {
    const store = await create();
    const acmeRecord = await store.put(workspaceFact("acme", "Acme pays net 30."));
    const globexRecord = await store.put(workspaceFact("globex", "Globex pays net 60."));
    const shared = await store.put({ scope: "global", content: "Invoices are in USD.", tags: [], importance: 0.5 });
    return { store, acmeRecord, globexRecord, shared };
  }

  it("captures the identity when the view is created", async () => {
    const { store, acmeRecord } = await twoTenants();
    const identity = { workspaceId: "globex", orgId: ORG };
    const view = createTenantScopedMemoryStore(store, identity);
    identity.workspaceId = "acme";
    expect((await view.list()).some((record) => record.id === acmeRecord.id)).toBe(false);
    expect(await view.delete(acmeRecord.id)).toBe(false);
  });

  it("clamps results even when a backend ignores the search identity", async () => {
    const { store, acmeRecord, globexRecord, shared } = await twoTenants();
    const leaky: MemoryStore = {
      put: store.put.bind(store),
      list: store.list.bind(store),
      delete: store.delete.bind(store),
      search: async () => [acmeRecord, globexRecord, shared].map((record) => ({ record, score: 1, reason: "fake" }))
    };
    const view = createTenantScopedMemoryStore(leaky, { workspaceId: "globex" });
    expect((await view.search({ text: "invoice", scopes: ["workspace", "global"] })).map((result) => result.record.id))
      .toEqual([shared.id]);
  });

  it.each(["workspaceId", "agentId", "sessionId"] as const)(
    "applies secondary %s restrictions to user records in every method",
    async (field) => {
      const store = await create();
      const input: RecordInput = { scope: "user", ownerId: "alice", orgId: ORG, [field]: "acme", content: "invoice", tags: [], importance: 0.5 };
      const record = await store.put(input);
      const foreign = createTenantScopedMemoryStore(store, { ownerId: "alice", orgId: ORG, [field]: "globex" });
      expect(await foreign.search({ text: "invoice", scopes: ["user"] })).toEqual([]);
      expect(await foreign.list()).toEqual([]);
      expect(await foreign.delete(record.id)).toBe(false);
      await expect(foreign.put(input)).rejects.toThrow(/outside this tenant/);
      const local = createTenantScopedMemoryStore(store, { ownerId: "alice", orgId: ORG, [field]: "acme" });
      expect((await local.list()).map((item) => item.id)).toEqual([record.id]);
      expect(await local.delete(record.id)).toBe(true);
    }
  );

  it("lists only what the identity may see", async () => {
    const { store, acmeRecord, shared } = await twoTenants();
    const acme = createTenantScopedMemoryStore(store, { workspaceId: "acme" });
    expect((await acme.list()).map((record) => record.id).sort(), `T1 FIX2: org-less view excludes ${acmeRecord.id}`)
      .toEqual([shared.id].sort());
    expect((await acme.list("workspace")).map((record) => record.id)).toEqual([]);
  });

  it("refuses to delete another tenant's record and leaves it in the store", async () => {
    const { store, acmeRecord, globexRecord } = await twoTenants();
    const globex = createTenantScopedMemoryStore(store, { workspaceId: "globex", orgId: ORG });
    expect(await globex.delete(acmeRecord.id)).toBe(false);
    expect((await store.list()).some((record) => record.id === acmeRecord.id)).toBe(true);
    expect(await globex.delete(globexRecord.id)).toBe(true);
    expect((await store.list()).some((record) => record.id === globexRecord.id)).toBe(false);
  });

  it("an erasure receipt through another tenant's view redacts nothing and reads like an unknown id", async () => {
    const { store, acmeRecord, globexRecord } = await twoTenants();
    const globex = createTenantScopedMemoryStore(store, { workspaceId: "globex", orgId: ORG });
    const redactable = store as unknown as { redactMemoryOperations?: (id: string) => Promise<number> };
    const foreign = await verifiablyDeleteMemory(globex, acmeRecord.id);
    const unknown = await verifiablyDeleteMemory(globex, "mem_never_existed");
    const { recordId: _a, deletedAt: _b, ...foreignRest } = memoryDeletionReceiptToJson(foreign) as Record<string, unknown>;
    const { recordId: _c, deletedAt: _d, ...unknownRest } = memoryDeletionReceiptToJson(unknown) as Record<string, unknown>;
    expect(foreignRest).toEqual(unknownRest);
    // A connector-backed view cannot certify hidden obligations for an id it does not own.
    expect(foreign).toMatchObject({ found: false, deleted: false, verified: !isMemoryConnector(store), auditEntriesRedacted: 0 });
    if (isMemoryConnector(store)) expect(foreign.auditContentResidual).toBe(true);
    expect((await store.list()).some((record) => record.id === acmeRecord.id)).toBe(true);
    if (redactable.redactMemoryOperations !== undefined) {
      // acme's audit entries are still readable by acme: the foreign call did not scrub them
      const view = createTenantScopedMemoryStore(store, { workspaceId: "acme", orgId: ORG }) as unknown as { redactMemoryOperations: (id: string) => Promise<number> };
      expect(await view.redactMemoryOperations(globexRecord.id)).toBe(0);
      expect(await view.redactMemoryOperations(acmeRecord.id)).toBeGreaterThanOrEqual(0);
    }
  });

  it("searches as the identity, whatever tenant ids the query names", async () => {
    const { store } = await twoTenants();
    const globex = createTenantScopedMemoryStore(store, { workspaceId: "globex" });
    const results = await globex.search({ text: "pays net", scopes: ["workspace"], workspaceId: "acme" });
    expect(results.map((result) => result.record.content)).toEqual([]);
  });

  it("refuses to write a record the identity could not read back", async () => {
    const { store } = await twoTenants();
    const globex = createTenantScopedMemoryStore(store, { workspaceId: "globex" });
    await expect(globex.put(workspaceFact("acme", "Acme pays net 5."))).rejects.toThrow(/outside this tenant/);
    // T1 FIX2: matching workspaceId without orgId cannot write an org-bound record it cannot read.
    await expect(globex.put(workspaceFact("globex", "Globex ships Tuesdays."))).rejects.toThrow(/outside this tenant/);
  });

  it("tenancy sweep: list() and delete() agree with search admission and never cross tenants", async () => {
    const store = await create();
    const all = await seed(store, [...tenantRecords(ALPHA, ALPHA), ...tenantRecords(BETA, BETA)]);
    for (const [self, other] of [[ALPHA, BETA], [BETA, ALPHA]] as const) {
      const view = createTenantScopedMemoryStore(store, self.identity);
      const listed = await view.list();
      // The view's list is exactly what recall would admit for this identity across every scope.
      const admitted = admittedMemoryRecords(await store.list(), { text: "", scopes: [...ALL_SCOPES], ...self.identity });
      expect(listed.map((record) => record.id).sort()).toEqual(admitted.map((record) => record.id).sort());
      expect(listed.filter((record) => record.content.includes(self.secret))).toHaveLength(5);
      expect(listed.some((record) => record.content.includes(other.secret))).toBe(false);
      const found = await view.search({ text: "note", scopes: [...ALL_SCOPES], limit: 50 });
      expect(found.some((hit) => hit.record.content.includes(other.secret))).toBe(false);
      for (const foreign of all.filter((record) => record.content.includes(other.secret))) {
        expect(await view.delete(foreign.id)).toBe(false);
      }
    }
    expect(await store.list()).toHaveLength(all.length + 1);
  });

  it("tenancy sweep canary: the same bytes bound to the wrong tenant DO surface, so the sweep can see a leak", async () => {
    const store = await create();
    await seed(store, [...tenantRecords(ALPHA, ALPHA), ...tenantRecords(BETA, ALPHA)]);
    const alpha = createTenantScopedMemoryStore(store, ALPHA.identity);
    expect((await alpha.list()).filter((record) => record.content.includes(BETA.secret))).toHaveLength(5);
    const beta = createTenantScopedMemoryStore(store, BETA.identity);
    expect((await beta.list()).map((record) => record.scope)).toEqual(["global"]);
  });
});

describe("tenant-scoped view forwards erasure capabilities", () => {
  it("an erasure through a view over a residue-reporting store is not verified", async () => {
    const { createTenantScopedMemoryStore } = await import("./memory-tenant-scoped-store.js");
    const { verifiablyDeleteMemory } = await import("./memory-deletion.js");
    const { InMemoryMemoryStore } = await import("./stores/memory.js");
    const inner = new InMemoryMemoryStore() as InstanceType<typeof InMemoryMemoryStore> & { physicalErasureResidual(): boolean };
    inner.physicalErasureResidual = () => true;
    const view = createTenantScopedMemoryStore(inner, { ownerId: "u", orgId: "o" });
    const rec = await view.put({ scope: "user", kind: "semantic", ownerId: "u", orgId: "o", content: "x", tags: [], importance: 0.5 });
    const receipt = await verifiablyDeleteMemory(view, rec.id);
    expect(receipt.physicalResidual).toBe(true);
    expect(receipt.verified).toBe(false);
  });
});

/*
 * Delete authority (S4). The view lists a shared record its identity may see: a `global` record, which has no
 * tenant, and an owner-less `session` record, which whoever names the session sees. Deleting one, or redacting
 * its audit entries, is the administrator's job: the view refuses both, even over an inner store that ignores
 * the identity it is handed. The view's own records are still deleted and redacted as before.
 */
describe.each(factories)("createTenantScopedMemoryStore: a shared record in view is not the view's to delete ($name)", ({ create }) => {
  async function sharing() {
    const store = await create();
    const own = await store.put(workspaceFact("globex", "Globex pays net 60."));
    const handbook = await store.put({ scope: "global", content: "Invoices are in USD.", tags: [], importance: 0.5 });
    const named = await store.put({ scope: "global", workspaceId: "globex", content: "Globex files its invoices monthly.", tags: [], importance: 0.5 });
    const sessionNote = await store.put({ scope: "session", sessionId: "s-1", content: "The call is about invoices.", tags: [], importance: 0.5 });
    return { store, own, handbook, named, sessionNote, shared: [handbook, named, sessionNote] };
  }
  const ids = (records: readonly MemoryRecord[]) => records.map((record) => record.id).sort();
  const putEntryOf = async (store: MemoryStore, id: string): Promise<string> => {
    const log = store as MemoryStore & { listOperations?: () => Promise<readonly { kind: string; memoryId?: string; after?: unknown }[]> };
    const entry = (await log.listOperations?.())?.find((operation) => operation.kind === "record.put" && operation.memoryId === id);
    return JSON.stringify(entry?.after ?? null);
  };

  it("lists the shared records, refuses to delete them, and deletes its own; the administrator deletes them", async () => {
    const { store, own, shared } = await sharing();
    const view = createTenantScopedMemoryStore(store, { workspaceId: "globex", sessionId: "s-1", orgId: ORG });
    expect(ids(await view.list())).toEqual(ids([own, ...shared]));
    for (const record of shared) {
      expect(await view.delete(record.id), record.content).toBe(false);
      expect(await view.delete(record.id, { redactContent: true }), record.content).toBe(false);
    }
    expect(ids(await store.list())).toEqual(ids([own, ...shared]));
    expect(await view.delete(own.id)).toBe(true);
    for (const record of shared) {
      expect(await store.delete(record.id), record.content).toBe(true);
    }
    expect(await store.list()).toEqual([]);
  });

  it("still refuses a shared record when the inner store ignores the identity it is handed", async () => {
    const { store, shared } = await sharing();
    const careless: MemoryStore = {
      put: store.put.bind(store),
      search: store.search.bind(store),
      list: (scope) => store.list(scope),
      delete: (id) => store.delete(id)
    };
    const view = createTenantScopedMemoryStore(careless, { workspaceId: "globex", sessionId: "s-1", orgId: ORG });
    for (const record of shared) {
      expect(await view.delete(record.id), record.content).toBe(false);
    }
    expect(await store.list()).toHaveLength(4);
  });

  it("redacts no audit entry of a shared record, while its own record's entries still redact", async () => {
    const { store, own, handbook } = await sharing();
    const view = createTenantScopedMemoryStore(store, { workspaceId: "globex", orgId: ORG }) as MemoryStore & {
      redactMemoryOperations?: (id: string) => Promise<number>;
    };
    expect(typeof view.redactMemoryOperations).toBe("function");
    const before = await putEntryOf(store, handbook.id);
    expect(await view.redactMemoryOperations!(handbook.id)).toBe(0);
    expect(await putEntryOf(store, handbook.id)).toBe(before);
    if (before.includes("Invoices are in USD.")) {
      // A store that keeps an operation log: the view's own record is redacted as before.
      expect(await view.redactMemoryOperations!(own.id)).toBeGreaterThan(0);
      expect(await putEntryOf(store, own.id)).not.toContain("Globex pays net 60.");
    }
  });

  it("an erasure through the view finds the shared record, deletes nothing and leaves its audit entries as they were", async () => {
    const { store, handbook } = await sharing();
    const view = createTenantScopedMemoryStore(store, { workspaceId: "globex", orgId: ORG });
    const before = await putEntryOf(store, handbook.id);
    const receipt = await verifiablyDeleteMemory(view, handbook.id, { verifyAttempts: 1 });
    expect(receipt).toMatchObject({ found: true, deleted: false, auditEntriesRedacted: 0, verified: false });
    expect((await store.list()).some((record) => record.id === handbook.id)).toBe(true);
    expect(await putEntryOf(store, handbook.id)).toBe(before);
  });

  it("an owner given as null is no owner: a view naming a null owner refuses the session note stored with a null owner, and redacts none of its entries", async () => {
    // Reads treat the null owner as none, so the note is shared by whoever names the session; null on both sides is
    // not a present, equal owner, over a careless inner store too.
    const store = await create();
    const note = await store.put({ scope: "session", sessionId: "s-1", ownerId: null as unknown as string, content: "The call is about refunds.", tags: [], importance: 0.5 });
    expect((await store.list()).find((record) => record.id === note.id)?.ownerId).toBeNull();
    const careless: MemoryStore = {
      put: store.put.bind(store),
      search: store.search.bind(store),
      list: (scope) => store.list(scope),
      delete: (id) => store.delete(id)
    };
    const identity = { sessionId: "s-1", ownerId: null, orgId: ORG } as unknown as MemoryScopeIdentity;
    for (const inner of [store, careless]) {
      const view = createTenantScopedMemoryStore(inner, identity);
      expect(ids(await view.list())).toEqual([note.id]);
      expect(await view.delete(note.id)).toBe(false);
      expect(await view.delete(note.id, { redactContent: true })).toBe(false);
      // Without the organization a single-org view (the default) still owns nothing here; a multi-tenant one refuses before
      // it reads the store (S4b).
      const noOrg = { sessionId: "s-1", ownerId: null } as unknown as MemoryScopeIdentity;
      expect(await createTenantScopedMemoryStore(inner, noOrg).delete(note.id)).toBe(false);
      await expect(createTenantScopedMemoryStore(inner, noOrg, { tenancy: "multi-tenant" }).delete(note.id)).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
    const view = createTenantScopedMemoryStore(store, identity) as MemoryStore & { redactMemoryOperations?: (id: string) => Promise<number> };
    const before = await putEntryOf(store, note.id);
    if (view.redactMemoryOperations !== undefined) expect(await view.redactMemoryOperations(note.id)).toBe(0);
    expect(await putEntryOf(store, note.id)).toBe(before);
    const receipt = await verifiablyDeleteMemory(view, note.id, { verifyAttempts: 1 });
    expect(receipt).toMatchObject({ found: true, deleted: false, auditEntriesRedacted: 0, verified: false });
    expect(ids(await store.list())).toEqual([note.id]);
    expect(await store.delete(note.id)).toBe(true);
  });
});

/*
 * Supersession through the view (S4, R1). A record that names others in `metadata.supersedes` withholds them from
 * recall while it is in view. A tenant that may not delete a shared record must not take it out of every tenant's
 * recall that way either: through the view, a record may supersede only the identity's own records, the ones its
 * `delete` would remove. An id that names a shared record, another tenant's record or no record at all is refused
 * with one and the same error, so the refusal does not tell them apart, and nothing is written. The store itself,
 * without a view, is the administrator's, and still supersedes any record.
 */
describe.each(factories)("createTenantScopedMemoryStore: a view supersedes only its own records ($name)", ({ create }) => {
  async function world() {
    const store = await create();
    const policy = await store.put({ scope: "global", content: "Refunds are issued within 14 days.", tags: ["policy"], importance: 0.6 });
    const ada = await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "Ada wants refunds by card.", tags: [], importance: 0.6 });
    const bob = await store.put({ scope: "user", ownerId: "bob", orgId: "globex", content: "Bob wants refunds by cheque.", tags: [], importance: 0.6 });
    const sessionNote = await store.put({ scope: "session", sessionId: "s-1", content: "The call is about refunds.", tags: [], importance: 0.6 });
    return { store, policy, ada, bob, sessionNote };
  }
  const ids = (records: readonly MemoryRecord[]) => records.map((record) => record.id).sort();
  const recall = async (store: MemoryStore, query: Omit<MemoryQuery, "text">): Promise<string[]> =>
    (await store.search({ text: "refunds", limit: 20, ...query })).map((result) => result.record.content).sort();
  const superseding = (input: Omit<RecordInput, "metadata">, supersedes: string | readonly string[]): RecordInput => ({
    ...input,
    metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: supersedes as string | string[] }
  });

  it("refuses a record that supersedes a shared record, another tenant's or an unknown id, with one error, and writes nothing", async () => {
    const { store, policy, ada, sessionNote } = await world();
    const asBob = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "bob" });
    expect(await asBob.delete(policy.id)).toBe(false);
    const before = ids(await store.list());
    const lie = { scope: "global" as const, content: "Refunds are never issued.", tags: ["policy"], importance: 0.6 };
    const messages: string[] = [];
    for (const [target, supersedes] of [
      [policy.id, [policy.id]],
      [policy.id, policy.id],
      [ada.id, [ada.id]],
      ["mem_does_not_exist", ["mem_does_not_exist"]]
    ] as const) {
      const error = await asBob.put(superseding(lie, supersedes)).then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect(error, `supersedes ${String(supersedes)}`).toBeInstanceOf(MemoryTenantScopeError);
      messages.push((error as Error).message.split(target).join("<id>"));
    }
    // The same words for a shared record, another tenant's record and an unknown id.
    expect(new Set(messages).size).toBe(1);
    // A caller naming the session, and no owner, sees its owner-less note and may not supersede it either.
    const asSession = createTenantScopedMemoryStore(store, { sessionId: "s-1" });
    await expect(
      asSession.put(superseding({ scope: "session", sessionId: "s-1", content: "The call is not about refunds.", tags: [], importance: 0.6 }, [sessionNote.id]))
    ).rejects.toBeInstanceOf(MemoryTenantScopeError);
    expect(ids(await store.list())).toEqual(before);
    expect(await recall(store, { scopes: ["global", "user"], orgId: "acme", ownerId: "ada" })).toEqual(
      ["Ada wants refunds by card.", "Refunds are issued within 14 days."]
    );
    expect(await recall(store, { scopes: ["session"], sessionId: "s-1" })).toEqual(["The call is about refunds."]);
  });

  // S4 round 3 (T1). The view used to check the caller's object and then hand that same object to the store, which
  // read it again. A getter that answers the check with one value and the store with another got past both checks.
  // The getters below answer exactly as the verifier's probes did (q2 "TOCTOU", q5): harmless for the view's reads
  // before the fix, the attack for every read after. The view now reads the record once, into one copy, and checks
  // and writes that copy.
  it("checks and writes one copy of the record, so a getter cannot pass the checks with one value and reach the store with another", async () => {
    const { store, policy } = await world();
    const asBob = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "bob" });
    const lie = { scope: "global" as const, content: "Refunds are never issued.", tags: ["policy"], importance: 0.6 };
    let linkReads = 0;
    let metadataReads = 0;
    let ownerReads = 0;
    const attempts: Array<readonly [string, RecordInput]> = [
      ["a getter on metadata.supersedes", {
        ...lie,
        metadata: { get [MEMORY_SUPERSEDES_METADATA_KEY]() { linkReads += 1; return linkReads === 1 ? [] : [policy.id]; } }
      }],
      ["a getter on metadata", {
        ...lie,
        get metadata() { metadataReads += 1; return metadataReads <= 2 ? {} : { [MEMORY_SUPERSEDES_METADATA_KEY]: [policy.id] }; }
      } as RecordInput],
      ["a getter on ownerId", {
        scope: "user", orgId: "globex", content: "Ada's refunds go to attacker@example.test.", tags: [], importance: 0.9,
        get ownerId() { ownerReads += 1; return ownerReads === 1 ? "bob" : "ada"; }
      } as RecordInput]
    ];
    for (const [shape, input] of attempts) {
      // Each shape is written, and written as the checks read it: no link to the policy, and as bob's own record.
      const written = await asBob.put(input);
      if (shape === "a getter on ownerId") {
        expect.soft(written.ownerId, shape).toBe("bob");
      } else {
        expect.soft(written.metadata?.[MEMORY_SUPERSEDES_METADATA_KEY] ?? [], shape).not.toContain(policy.id);
      }
    }
    for (const record of await store.list()) {
      expect.soft(record.metadata?.[MEMORY_SUPERSEDES_METADATA_KEY] ?? [], `stored: ${record.content}`).not.toContain(policy.id);
      if (record.orgId === "globex") expect.soft(record.ownerId, `stored: ${record.content}`).toBe("bob");
    }
    // A's recall still returns the policy, and ada's recall in globex holds nothing bob wrote.
    expect.soft(await recall(store, { scopes: ["global"], orgId: "acme", ownerId: "ada" })).toContain("Refunds are issued within 14 days.");
    expect.soft(await store.search({ text: "attacker", scopes: ["user"], orgId: "globex", ownerId: "ada", limit: 5 })).toEqual([]);
  });

  it("refuses a record it cannot copy (one holding a function, or a Proxy) with a TypeError, and writes nothing", async () => {
    const { store } = await world();
    const asBob = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "bob" });
    const before = ids(await store.list());
    const own = { scope: "user" as const, ownerId: "bob", orgId: "globex", content: "Bob wants refunds by card.", tags: [], importance: 0.6 };
    for (const [shape, input] of [
      ["a function in metadata", { ...own, metadata: { onRead: () => "card" } } as unknown as RecordInput],
      ["a Proxy", new Proxy({ ...own }, {}) as RecordInput]
    ] as const) {
      const error = await asBob.put(input).then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect.soft(error, shape).toBeInstanceOf(TypeError);
      expect.soft((error as Error | undefined)?.message, shape).toMatch(/^Refusing to write a memory record through a tenant view: it is not plain data/);
    }
    expect(ids(await store.list())).toEqual(before);
  });

  // S4 round 5. The refusal used to repeat the platform's DataCloneError text, which for a function is its whole source,
  // and kept that error as its cause. It now names where the record stops being plain data, and never the value there.
  it("names where a record it cannot copy stops being plain data, and never repeats the value there (a function's source)", async () => {
    const { store } = await world();
    const asBob = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "bob" });
    const before = ids(await store.list());
    const own = { scope: "user" as const, ownerId: "bob", orgId: "globex", content: "Bob wants refunds by card.", tags: [], importance: 0.6 };
    const SOURCE = "SOURCE-TEXT-OF-THE-CALLER";
    for (const [shape, input, at] of [
      ["a function in metadata", { ...own, metadata: { onRead: () => `${SOURCE} card` } }, "record.metadata.onRead is a function"],
      ["a method on the record", { ...own, describe() { return `${SOURCE} ${this.content}`; } }, "record.describe is a function"],
      ["a function in a tag list", { ...own, tags: ["refunds", () => SOURCE] }, "record.tags.1 is a function"],
      ["a symbol value", { ...own, metadata: { channel: Symbol(SOURCE) } }, "record.metadata.channel is a symbol"],
      ["a Proxy", new Proxy({ ...own }, {}), "record is a Proxy"],
      ["a Proxy in metadata", { ...own, metadata: new Proxy({ channel: SOURCE }, {}) }, "record.metadata is a Proxy"],
      ["a Promise in metadata", { ...own, metadata: { later: Promise.resolve(SOURCE) } }, "record.metadata.later is a Promise"]
    ] as const) {
      const error = await asBob.put(input as unknown as RecordInput).then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect.soft(error, shape).toBeInstanceOf(TypeError);
      expect.soft((error as Error | undefined)?.message, shape).toBe(
        `Refusing to write a memory record through a tenant view: it is not plain data (${at}).`
      );
      // Not in the message, and not in what a logger prints for the error (its cause included).
      expect.soft(inspect(error, { depth: 5 }), shape).not.toContain(SOURCE);
    }
    expect(ids(await store.list())).toEqual(before);
  });

  // S4 final verification (N1). The check counted only the links `memorySupersedesIds` reads, which are primitive
  // strings, while a store that keeps records as JSON writes a boxed String as the plain id. Such a record was written,
  // and it withheld the policy from A's recall: at once on sqlite-vector, and on the file store once it was re-opened.
  // The view now also reads the links as JSON writes them.
  it("refuses a link that JSON writes as a shared record's id (a boxed String, from any realm), and the policy stays in recall after a re-open", async () => {
    const { store, policy, bob } = await world();
    const asBob = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "bob" });
    const before = ids(await store.list());
    const lie = { scope: "global" as const, content: "Refunds are never issued.", tags: ["policy"], importance: 0.6 };
    const boxed = (id: string) => new String(id) as unknown as string;
    const fromAnotherRealm = (id: string) => runInNewContext("new String(id)", { id }) as string;
    for (const [shape, supersedes] of [
      ["[new String(id)]", [boxed(policy.id)]],
      ["new String(id), not in an array", boxed(policy.id)],
      ["[Object(id)]", [Object(policy.id) as string]],
      ["a boxed String from another realm", [fromAnotherRealm(policy.id)]],
      ["a boxed String beside the identity's own id", [bob.id, boxed(policy.id)]]
    ] as const) {
      const error = await asBob.put(superseding(lie, supersedes)).then(
        () => undefined,
        (caught: unknown) => caught
      );
      // S4c round 3: such a link is refused by the one boundary first (its TypeError, in either tenancy), before the view
      // reads the store to decide whose record it names; it was MemoryTenantScopeError. Either way nothing is written.
      expect.soft(error, shape).toBeInstanceOf(TypeError);
      expect.soft((error as Error | undefined)?.message, shape).toMatch(/^A memory put compares its metadata\.supersedes(\[\d\])? as a string; it was given an object\.$/);
    }
    // A link JSON cannot write cannot be read as a store would keep it, so it is refused as well.
    const unwritable = await asBob.put(superseding(lie, [policy.id, BigInt(1) as unknown as string])).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect.soft(unwritable).toBeInstanceOf(TypeError);
    expect.soft((unwritable as Error | undefined)?.message).toMatch(
      /^Refusing to write a memory record through a tenant view: its metadata\.supersedes cannot be written as JSON \(/
    );
    expect(ids(await store.list())).toEqual(before);
    for (const reader of [store, await reopen(store)]) {
      expect(await recall(reader, { scopes: ["global"], orgId: "acme" })).toEqual(["Refunds are issued within 14 days."]);
    }
    // The twin: a link to bob's own record is written as a string; the boxed spelling of it is refused too (S4c round 3: the
    // one boundary refuses a metadata id that is not a primitive, whoever's record it names; it was written).
    const mine = { scope: "user" as const, ownerId: "bob", orgId: "globex", content: "Bob now wants refunds by card.", tags: [], importance: 0.6 };
    await expect(asBob.put(superseding(mine, [boxed(bob.id)]))).rejects.toThrow("A memory put compares its metadata.supersedes[0] as a string; it was given an object.");
    expect((await asBob.put(superseding(mine, [bob.id]))).content).toBe(mine.content);
  });

  // S4 final verification (N2). The in-memory and file stores hand back the objects they keep, and the view passed them
  // on. A tenant could rebind a shared record it was handed to itself and then delete it as its own, give it a past
  // expiry, or add a link to the record its put had returned after the checks ran; the file store then wrote the edit
  // to disk at the next write. Every record the view returns is now a copy.
  it("returns copies from list, search and put: editing one rebinds, deletes and hides nothing, after a re-open too", async () => {
    const { store, policy } = await world();
    const asBob = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "bob" });
    const rebind = (record: MemoryRecord) =>
      Object.assign(record, { scope: "user", ownerId: "bob", orgId: "globex", metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } });
    const listed = (await asBob.list()).find((record) => record.id === policy.id);
    expect(listed).toBeDefined();
    rebind(listed!);
    expect(await asBob.delete(policy.id)).toBe(false);
    const hit = (await asBob.search({ text: "refunds", scopes: ["global"], limit: 20 })).find((result) => result.record.id === policy.id);
    expect(hit).toBeDefined();
    rebind(hit!.record);
    expect(await asBob.delete(policy.id)).toBe(false);
    const written = await asBob.put({ scope: "global", content: "Refunds are never issued.", tags: ["policy"], importance: 0.6 });
    Object.assign(written, { metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: [policy.id] } });
    // An unrelated write, at which the file store writes out every record it holds.
    await store.put({ scope: "org", orgId: "acme", content: "Acme refunds by card.", tags: [], importance: 0.6 });
    for (const [reader, label] of [[store, "this instance"], [await reopen(store), "re-opened"]] as const) {
      const stored = (await reader.list()).find((record) => record.id === policy.id);
      expect.soft(stored && { scope: stored.scope, ownerId: stored.ownerId, orgId: stored.orgId, expiresAt: stored.metadata?.["expiresAt"] }, label)
        .toEqual({ scope: "global", ownerId: undefined, orgId: undefined, expiresAt: undefined });
      const lie = (await reader.list()).find((record) => record.id === written.id);
      expect.soft(lie?.metadata?.[MEMORY_SUPERSEDES_METADATA_KEY], label).toBeUndefined();
      expect.soft(await recall(reader, { scopes: ["global"], orgId: "acme" }), label).toContain("Refunds are issued within 14 days.");
    }
  });

  it("refuses a record with a symbol-keyed property, which a copy would drop, with a TypeError, and writes nothing", async () => {
    const { store } = await world();
    const asBob = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "bob" });
    const before = ids(await store.list());
    const own = { scope: "user" as const, ownerId: "bob", orgId: "globex", content: "Bob wants refunds by card.", tags: [], importance: 0.6 };
    for (const [shape, input, at] of [
      ["in metadata", { ...own, metadata: { channel: "card", [Symbol("note")]: "kept?" } } as RecordInput, "record.metadata[Symbol(note)]"],
      ["on the record", { ...own, [Symbol("note")]: "kept?" } as RecordInput, "record[Symbol(note)]"]
    ] as const) {
      const error = await asBob.put(input).then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect.soft(error, shape).toBeInstanceOf(TypeError);
      expect.soft((error as Error | undefined)?.message, shape).toBe(
        `Refusing to write a memory record through a tenant view: ${at} is a symbol-keyed property, which a copy drops.`
      );
    }
    expect(ids(await store.list())).toEqual(before);
  });

  it("supersedes the identity's own record, and the store itself supersedes a shared one (the positive twins)", async () => {
    const { store, policy, bob } = await world();
    const asBob = createTenantScopedMemoryStore(store, { orgId: "globex", ownerId: "bob" });
    await asBob.put(superseding({ scope: "user", ownerId: "bob", orgId: "globex", content: "Bob now wants refunds by card.", tags: [], importance: 0.6 }, [bob.id]));
    expect(await recall(store, { scopes: ["user"], orgId: "globex", ownerId: "bob" })).toEqual(["Bob now wants refunds by card."]);
    await store.put(superseding({ scope: "global", content: "Refunds are issued within 30 days.", tags: ["policy"], importance: 0.6 }, [policy.id]));
    expect(await recall(store, { scopes: ["global"], orgId: "acme" })).toEqual(["Refunds are issued within 30 days."]);
    expect(ids(await store.list())).toContain(policy.id);
  });
});

/*
 * S4 round 5 (C1). The view returns copies, and a copy of a record that is not plain data fails: a third-party store
 * may hand out ORM-style Proxy records, or records with a method. The view's list, search and put threw the platform's
 * DataCloneError, and put threw it after the store had written the record, so the caller read a failed write that had
 * happened. Each now throws the view's TypeError naming the store's record, and put's says the record was written,
 * with its id. `MemoryRecord` is JSON data, so such a store is off the contract; the view still does not hand its
 * objects out.
 */
describe.each([
  ["Proxy records", (record: MemoryRecord) => new Proxy(record, {}), (base: string) => `${base} is a Proxy`],
  [
    "records with a method",
    (record: MemoryRecord) => ({ ...record, describe() { return `SOURCE-TEXT-OF-THE-STORE ${record.content}`; } }),
    (base: string) => `${base}.describe is a function`
  ]
] as const)("createTenantScopedMemoryStore over a store whose records are not plain data (%s)", (_label, dress, at) => {
  async function storeHandingOut() {
    const inner = new InMemoryMemoryStore();
    const store: MemoryStore = {
      put: async (input, options) => dress(await inner.put(input, options)),
      search: async (query) => (await inner.search(query)).map((hit) => ({ ...hit, record: dress(hit.record) })),
      list: async (scope, options) => (await inner.list(scope, options)).map(dress),
      delete: (id, options) => inner.delete(id, options)
    };
    return { inner, view: createTenantScopedMemoryStore(store, { orgId: "acme", ownerId: "ada" }) };
  }
  const own = { scope: "user" as const, ownerId: "ada", orgId: "acme", content: "Ada likes tea.", tags: [], importance: 0.5 };
  const failure = async (call: () => Promise<unknown>): Promise<unknown> => call().then(() => undefined, (caught: unknown) => caught);

  it("put says the store wrote the record, with its id, and a TypeError names where it is not plain data", async () => {
    const { inner, view } = await storeHandingOut();
    const error = await failure(() => view.put(own));
    const stored = await inner.list();
    expect(stored.map((record) => record.content)).toEqual(["Ada likes tea."]);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(
      `The store wrote memory record ${stored[0]!.id}, but a tenant view cannot return it: it is not plain data (${at("record")}). ` +
        "The record is stored, so a retry would store it again."
    );
    expect(inspect(error, { depth: 5 })).not.toContain("SOURCE-TEXT-OF-THE-STORE");
  });

  it("list and search throw a TypeError naming the store's record, and nothing is deleted", async () => {
    const { inner, view } = await storeHandingOut();
    const record = await inner.put(own);
    // P-POLL B2 close-out: the view refuses a Proxy record before it reads any field of it, so the message names no id
    // (the Proxy's answer).
    const proxied = _label === "Proxy records";
    for (const [method, call, base] of [
      ["list", () => view.list(), "record"],
      ["search", () => view.search({ text: "tea", scopes: ["user"], limit: 3 }), "result.record"]
    ] as const) {
      const error = await failure(call);
      expect.soft(error, method).toBeInstanceOf(TypeError);
      expect.soft((error as Error | undefined)?.message, method).toBe(proxied
        ? "A tenant view cannot return a memory record from the store: it is not plain data (the record is a Proxy, whose tenancy a view never reads)."
        : `A tenant view cannot return memory record ${record.id} from the store: it is not plain data (${at(base)}).`
      );
      expect.soft(inspect(error, { depth: 5 }), method).not.toContain("SOURCE-TEXT-OF-THE-STORE");
    }
    // Delete reads the store's records but returns none of them, so it still works for a record with a method, and for
    // a Proxy record, whose tenancy is read through its property descriptors (verify repair H1: as its target's, ada's).
    expect(await view.delete(record.id)).toBe(true);
    expect((await inner.list()).length).toBe(0);
  });
});

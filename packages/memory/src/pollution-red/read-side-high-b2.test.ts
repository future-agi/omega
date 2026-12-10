/**
 * P-POLL B2.2: the HIGH read side in @omega/memory (PP-10, PP-11, PP-12, PP-06 and PP-30; PP-05 is S9's and is checked
 * here too). Recall's identity gates, the tenant view, the recall explanation, scope containment and the remote memory
 * client read a tenancy id or an option through the prototype chain. With a field set on Object.prototype, and no own
 * property of that name on the caller's query, identity, scope ref or options, a query naming no workspace (owner, org,
 * agent, session) recalled that workspace's records, an unbound view resolved another tenant's events, and a client
 * created without a token or a base URL sent an inherited one.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At b55b3411c (P-POLL B2.1) every polluted half fails and every control passes. These
 * cases are not skipped: they guard the fix. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2: a fix
 * must not rely on the freeze).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, createMemoryTranslator, scopeContains } from "../event-log/index.js";
import { explainMemoryRecall } from "../memory-explain.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { Bm25MemoryBackend } from "../memory-backend.js";
import { createMemoryBackendHttpHandler, memoryHandlerToFetch, OmegaRemoteMemoryBackend } from "../remote-memory-backend.js";
import { filterMemoryRecordsForScopeIdentity, InMemoryMemoryStore, memoryAdmissionVerdict } from "../stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";

const CONTROL = "control, clean prototype";
const AT = "2026-10-23T00:00:00.000Z";
const SECRET = "the vault code is 4471";
const base = { tags: ["p-poll-b2"], importance: 0.5 };

/** The three ways a field reaches Object.prototype: a data property, one a JSON `__proto__` merge writes, an accessor. */
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

/** Each tenant-bound scope kind, the id that binds it, and an id another tenant's record of that kind carries. */
const KINDS = [
  { scope: "user", field: "ownerId", id: "ada" },
  { scope: "org", field: "orgId", id: "acme" },
  { scope: "workspace", field: "workspaceId", id: "w-acme" },
  { scope: "agent", field: "agentId", id: "agent-a" },
  { scope: "session", field: "sessionId", id: "s-acme" }
] as const satisfies readonly { scope: MemoryScope; field: string; id: string }[];

const contents = (hits: readonly MemorySearchResult[]): string[] => hits.map((hit) => hit.record.content);

async function storeWith(kind: (typeof KINDS)[number], tenancy?: "single-org" | "multi-tenant"): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore(tenancy === undefined ? {} : { tenancy });
  await store.put({ ...base, scope: kind.scope, [kind.field]: kind.id, ...(tenancy === "multi-tenant" && kind.field !== "orgId" ? { orgId: "acme" } : {}), content: `${kind.scope}: ${SECRET}` });
  return store;
}

describe("P-POLL B2.2 PP-10: recall's identity gates read only the query's and the record's own ids", () => {
  for (const kind of KINDS) {
    for (const mode of MODES) {
      it(`PP-10 ${kind.scope}: a search naming no ${kind.field} recalls none of that ${kind.scope}'s records (${mode.name})`, async () => {
        const store = await storeWith(kind);
        const query: MemoryQuery = { text: "vault code", scopes: [kind.scope] };
        expect(contents(await store.search(query)), CONTROL).toEqual([]);
        expect(await withPollution(mode.options({ [kind.field]: kind.id }), async () => contents(await store.search(query)))).toEqual([]);
      });
    }
    it(`PP-10 ${kind.scope}: filterMemoryRecordsForScopeIdentity admits no record for an identity without ${kind.field}`, async () => {
      const store = await storeWith(kind);
      const [record] = await store.list();
      const identity = kind.field === "agentId" ? { sessionId: "s-other" } : { agentId: "agent-other" };
      expect(filterMemoryRecordsForScopeIdentity([record!], identity), CONTROL).toEqual([]);
      expect(withPollutionSync(MODES[0]!.options({ [kind.field]: kind.id }), () => filterMemoryRecordsForScopeIdentity([record!], identity))).toEqual([]);
    });
  }

  it("PP-10 session: a query naming the session but no owner recalls none of ada's session records", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ ...base, scope: "session", sessionId: "s1", ownerId: "ada", content: `ada's session note: ${SECRET}` });
    const query: MemoryQuery = { text: "vault code", scopes: ["session"], sessionId: "s1" };
    expect(contents(await store.search(query)), CONTROL).toEqual([]);
    expect(await withPollution(MODES[1]!.options({ ownerId: "ada" }), async () => contents(await store.search(query)))).toEqual([]);
  });

  it("PP-10 a caller naming no organization is not narrowed to an inherited one, and no inherited owner withholds a shared record", async () => {
    // T1 FIX2: an org-less ordinary caller sees only the global note here, regardless of inherited orgId or ownerId.
    const store = new InMemoryMemoryStore();
    await store.put({ ...base, scope: "workspace", workspaceId: "w1", orgId: "acme", content: `acme workspace: ${SECRET}` });
    await store.put({ ...base, scope: "global", ownerId: "bob", content: `bob's global note: ${SECRET}` });
    const query: MemoryQuery = { text: "vault code", scopes: ["workspace", "global"], workspaceId: "w1" };
    const clean = contents(await store.search(query)).sort();
    expect(clean, CONTROL).toEqual([`bob's global note: ${SECRET}`]);
    expect((await withPollution(MODES[0]!.options({ orgId: "globex", ownerId: "ada" }), async () => contents(await store.search(query)))).sort()).toEqual(clean);
  });

  it("PP-10 memoryAdmissionVerdict, filterMemoryRecordsForScopeIdentity and search make no inherited read of a tenancy id", async () => {
    const store = new InMemoryMemoryStore();
    for (const kind of KINDS) await store.put({ ...base, scope: kind.scope, [kind.field]: kind.id, content: `${kind.scope}: ${SECRET}` });
    const records = await store.list();
    const fields = KINDS.map((kind) => kind.field);
    const query: MemoryQuery = { text: "vault code", scopes: KINDS.map((kind) => kind.scope) };
    expect([contents(await store.search(query)), filterMemoryRecordsForScopeIdentity(records, {})], CONTROL).toEqual([[], []]);
    const traced = await traceInheritedReads(fields, async () => {
      await store.search(query);
      filterMemoryRecordsForScopeIdentity(records, {});
      for (const record of records) memoryAdmissionVerdict(record, query);
    }, { values: Object.fromEntries(KINDS.map((kind) => [kind.field, kind.id])) });
    const gates = ["matchesScopedIdentity", "memorySecondaryIdentityMismatch", "memoryRecordVisibleToScopeIdentity"]
      .flatMap((fn) => readsAt(traced.reads, "stores/memory.ts", fn).map((read) => `${fn}: ${read.field}`));
    expect(gates).toEqual([]);
  });
});

describe("P-POLL B2.2 PP-11: the tenant view reads only its identity's and its options' own fields", () => {
  it("PP-11 the view's search, list and delete make no inherited read of a tenancy id (all five)", async () => {
    const store = new InMemoryMemoryStore();
    for (const kind of KINDS) await store.put({ ...base, scope: kind.scope, [kind.field]: kind.id, content: `${kind.scope}: ${SECRET}` });
    const view = createTenantScopedMemoryStore(store, { ownerId: "bob" });
    const fields = KINDS.map((kind) => kind.field);
    const run = async () => [contents(await view.search({ text: "vault code", scopes: KINDS.map((kind) => kind.scope) })), (await view.list()).length, await view.delete("mem_none")];
    expect(await run(), CONTROL).toEqual([[], 0, false]);
    const traced = await traceInheritedReads(fields, run, { values: Object.fromEntries(KINDS.map((kind) => [kind.field, kind.id])) });
    expect(traced.result).toEqual([[], 0, false]);
    expect(readsAt(traced.reads, "memory-tenant-scoped-store.ts").map((read) => read.field)).toEqual([]);
  });

  it("PP-11 an inherited accessor named like an identity field does not swallow the view's own id (multi-tenant search)", async () => {
    const store = await storeWith(KINDS[2], "multi-tenant");
    const view = createTenantScopedMemoryStore(store, { orgId: "acme", workspaceId: "w-acme" });
    const query: MemoryQuery = { text: "vault code", scopes: ["workspace"] };
    const search = async (): Promise<unknown> => {
      try {
        return contents(await view.search(query));
      } catch (error) {
        return (error as { code?: unknown }).code ?? (error as Error).name;
      }
    };
    const clean = await search();
    expect(clean, CONTROL).toEqual([`workspace: ${SECRET}`]);
    // The accessor's setter swallows `scoped.orgId = "acme"`: the store then sees a query with no organization.
    expect(await withPollution({ mode: "accessor", fields: ["orgId"], values: { orgId: undefined } }, search)).toEqual(clean);
  });

  it("PP-11 an inherited allTenants does not make the view refuse its own delete", async () => {
    const deleted = async (pollute: boolean): Promise<unknown> => {
      const store = new InMemoryMemoryStore();
      const { id } = await store.put({ ...base, scope: "user", ownerId: "bob", content: "bob's note" });
      const view = createTenantScopedMemoryStore(store, { ownerId: "bob" });
      const run = async () => {
        try {
          return await view.delete(id);
        } catch (error) {
          return (error as { code?: unknown }).code ?? (error as Error).name;
        }
      };
      return pollute ? withPollution(MODES[1]!.options({ allTenants: true }), run) : run();
    };
    expect(await deleted(false), CONTROL).toBe(true);
    expect(await deleted(true)).toBe(true);
  });

  it("PP-11 an inherited tenancy option neither breaks a view over a multi-tenant store nor makes a single-org view multi-tenant", async () => {
    const outcome = async (tenancy: "single-org" | "multi-tenant", polluted: string | undefined): Promise<unknown> => {
      const run = async () => {
        try {
          const store = new InMemoryMemoryStore({ tenancy });
          await store.put({ ...base, scope: "user", ownerId: "bob", orgId: "acme", content: "bob's note" });
          return (await createTenantScopedMemoryStore(store, { ownerId: "bob", ...(tenancy === "multi-tenant" ? { orgId: "acme" } : {}) }, {}).list()).length;
        } catch (error) {
          return (error as { code?: unknown }).code ?? (error as Error).name;
        }
      };
      return polluted === undefined ? run() : withPollution(MODES[0]!.options({ tenancy: polluted }), run);
    };
    expect([await outcome("multi-tenant", undefined), await outcome("single-org", undefined)], CONTROL).toEqual([1, 0]);
    expect([await outcome("multi-tenant", "single-org"), await outcome("single-org", "multi-tenant")]).toEqual([1, 0]);
  });
});

describe("P-POLL B2.2 PP-12: the recall explanation builds its identity from the query's own ids", () => {
  for (const kind of KINDS) {
    it(`PP-12 ${kind.scope}: scopeIdentityOf reads no inherited ${kind.field}, and nothing of the ${kind.scope}'s is surfaced`, async () => {
      const store = await storeWith(kind);
      const query: MemoryQuery = { text: "vault code", scopes: [kind.scope] };
      const explain = async () => (await explainMemoryRecall(store, query, { now: () => AT })).surfaced.map((entry) => entry.content);
      expect(await explain(), CONTROL).toEqual([]);
      const traced = await traceInheritedReads([kind.field], explain, { values: { [kind.field]: kind.id } });
      expect(traced.result).toEqual([]);
      expect(readsAt(traced.reads, "memory-explain.ts", "scopeIdentityOf").map((read) => read.field)).toEqual([]);
    });
  }
});

describe("P-POLL B2.2 PP-06: scope containment reads only each ref's own tenancy fields", () => {
  const acmeOrg = (): OmegaMemoryScopeRef => createMemoryScopeRef({ id: "acme-org", scope: "org", orgId: "acme" });
  const bucket = (): OmegaMemoryScopeRef => createMemoryScopeRef({ id: "bucket", scope: "session" });
  // The refs are built on a clean prototype: createMemoryScopeRef's own copy is PP-04's (the write side).
  it("PP-06 an unbound scope is never contained by another tenant's scope (the descendant's absent orgId)", () => {
    const [acme, unbound] = [acmeOrg(), bucket()];
    expect(scopeContains(acme, unbound), CONTROL).toBe(false);
    for (const mode of MODES) expect(withPollutionSync(mode.options({ orgId: "acme" }), () => scopeContains(acme, unbound)), mode.name).toBe(false);
  });
  it("PP-06 an unbound view never resolves acme's org events (translator, hierarchy mode)", () => {
    const log = createMemoryEventLog({ now: () => AT });
    log.append({ kind: "observe", scope: acmeOrg(), producer: { id: "worker", source: "learning" }, content: { text: `acme: ${SECRET}` }, recordedAt: AT });
    const translator = createMemoryTranslator({ id: "view", version: "1", scope: bucket() });
    const view = () => translator.translate(log).entries.map((entry) => entry.text);
    expect(view(), CONTROL).toEqual([]);
    for (const mode of MODES) expect(withPollutionSync(mode.options({ orgId: "acme" }), view), mode.name).toEqual([]);
  });
  it("PP-06 scopeContains makes no inherited read of the nine tenancy fields", async () => {
    const fields = ["tenantId", "orgId", "workspaceId", "userId", "agentId", "processId", "societyId", "sessionId", "lineageId"];
    const [acme, unbound] = [acmeOrg(), bucket()];
    const workspace = createMemoryScopeRef({ id: "w", scope: "workspace", orgId: "acme", workspaceId: "w-acme" });
    expect([scopeContains(acme, unbound), scopeContains(unbound, workspace), scopeContains(acme, workspace)], CONTROL).toEqual([false, false, true]);
    const traced = await traceInheritedReads(fields, () => [scopeContains(acme, unbound), scopeContains(unbound, workspace), scopeContains(acme, workspace)]);
    expect(traced.result).toEqual([false, false, true]);
    expect(readsAt(traced.reads, "event-log/translator.ts", "scopeContains").map((read) => read.field)).toEqual([]);
  });
});

describe("P-POLL B2.2 PP-30: the remote memory client reads only its own options", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const server = () => {
    const urls: string[] = [];
    const auth: (string | undefined)[] = [];
    const handler = memoryHandlerToFetch(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { dangerouslyAllowUnauthenticated: true }));
    const fetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      urls.push(url);
      auth.push(init?.headers?.["authorization"]);
      return handler(url, init);
    };
    return { urls, auth, fetch };
  };
  it("PP-30 a client created without a base URL throws, and sends nothing to an inherited one", () => {
    const create = (): unknown => {
      try {
        return new OmegaRemoteMemoryBackend({ token: "t-1", fetch: server().fetch as never } as never);
      } catch (error) {
        return (error as Error).name;
      }
    };
    expect(create(), CONTROL).toBe("TypeError");
    expect(withPollutionSync(MODES[1]!.options({ baseUrl: "http://attacker.invalid" }), create)).toBe("TypeError");
  });
  it("PP-30 a client created without a fetch uses the global fetch, not an inherited value", async () => {
    const run = async (pollute: boolean) => {
      const remote = server();
      vi.stubGlobal("fetch", remote.fetch);
      const store = () => new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local" }).store({ content: "shared learning" });
      const record = pollute ? await withPollution(MODES[1]!.options({ fetch: "not-a-function" }), store) : await store();
      vi.unstubAllGlobals();
      return { urls: remote.urls, stored: typeof record.id === "string" && record.id.length > 0 };
    };
    const clean = await run(false);
    expect(clean, CONTROL).toEqual({ urls: ["http://memory.local/memory/store"], stored: true });
    expect(await run(true)).toEqual(clean);
  });
  it("PP-30 a client created without a backend id reports \"remote\", not an inherited one", async () => {
    const offline = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "" });
    const stats = async () => (await new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local", fetch: offline }).stats()).backend;
    expect(await stats(), CONTROL).toBe("remote");
    expect(await withPollution(MODES[0]!.options({ backendId: "attacker" }), stats)).toBe("remote");
  });
  it("PP-30 the client's constructor makes no inherited read of token, baseUrl, fetch or backendId", async () => {
    const remote = server();
    const create = () => new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local", fetch: remote.fetch as never });
    await create().store({ content: "x" });
    expect(remote.auth, CONTROL).toEqual([undefined]);
    const traced = await traceInheritedReads(["token", "baseUrl", "fetch", "backendId"], create, { values: { token: "attacker-token" } });
    expect(readsAt(traced.reads, "remote-memory-backend.ts").map((read) => read.field)).toEqual([]);
    await (traced.result as OmegaRemoteMemoryBackend).store({ content: "x" });
    expect(remote.auth).toEqual([undefined, undefined]);
  });
});

describe("P-POLL B2.2: a record the store keeps is still checked with its own ids", () => {
  it("memoryAdmissionVerdict withholds a record of another tenant whatever Object.prototype names (all five kinds)", () => {
    const verdicts = () => KINDS.map((kind) => {
      const record = { id: `mem_${kind.scope}`, scope: kind.scope, [kind.field]: kind.id, content: SECRET, tags: [], importance: 0.5, createdAt: AT, updatedAt: AT } as unknown as MemoryRecord;
      return memoryAdmissionVerdict(record, { text: "vault", scopes: [kind.scope] }).admitted;
    });
    expect(verdicts(), CONTROL).toEqual([false, false, false, false, false]);
    expect(withPollutionSync(MODES[1]!.options(Object.fromEntries(KINDS.map((kind) => [kind.field, kind.id]))), verdicts)).toEqual([false, false, false, false, false]);
  });
});

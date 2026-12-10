/**
 * P-POLL B2 close-out (ruling 57 cost, ruling 137 (4)) and its verify repair: how the own-field reads treat a Proxy. The
 * ruling-57 LoCoMo recall workload measured +3.7% CPU (+4.3% wall) against c753cf487, over the 3% bound, so ownField and
 * holdsField take the fast path: a field neither the object nor its own class or base object holds is absent without a
 * second read through the object, so a Proxy's `get` trap never answers it. The close-out also read every field of a
 * Proxy as absent; its verify (H1) showed that this fails open wherever an absent field means "no restriction". The
 * repair reads a Proxy through its property descriptors: a transparent Proxy reads as its target, and a `get` trap's
 * answer is never taken.
 *
 * Allowing flags: each memory gate that takes an options or query bag is called with a plain bag first (the control,
 * pinned), then with two Proxies whose `get` trap answers the allowing value: one over a target without the field, one
 * over a target that holds the refusing value. At 706c56c75 (B2 verify repair) both were read as allowing: a restore
 * moved acme's record to globex, a list returned and a delete removed another organization's record, and a search
 * recalled a quarantined record. Here each Proxy bag reads as its target does, and the gate answers as for the control.
 *
 * Restricting fields (verify H1): a transparent Proxy options bag `{ identity }` to a single-org store's `list` and
 * `delete`, and a transparent Proxy query to `search` and to a tenant view's `search`. At 731c11cef (the close-out head)
 * the store listed and deleted bob's record for ada's identity and refused the Proxy query as empty. Here each reads as
 * the plain bag. The process does not call hardenIntrinsics() (P-POLL B2 spec R57-2).
 */
import { describe, expect, it } from "vitest";
import { MEMORY_QUARANTINE_METADATA_KEY } from "../memory-quarantine.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { InMemoryMemoryStore, createMemoryRecord, memorySnapshotBundleFingerprint, type MemorySnapshotBundle } from "../stores/memory.js";

const CONTROL = "control, a plain options bag";
const base = { tags: ["p-poll-b2c"], importance: 0.5 };

/** The two Proxy shapes: a target without the allowing fields, and one that holds the refusing values; both traps answer `allowing`. */
function proxies(target: Record<string, unknown>, allowing: Record<string, unknown>, refusing: Record<string, unknown>): Record<string, object> {
  const trap = (held: object, key: PropertyKey, receiver: unknown) =>
    typeof key === "string" && Object.hasOwn(allowing, key) ? allowing[key] : Reflect.get(held, key, receiver);
  return {
    "a Proxy over a target without the field": new Proxy({ ...target }, { get: trap }),
    "a Proxy over a target holding the refusing value": new Proxy({ ...target, ...refusing }, { get: trap })
  };
}
async function outcome<T>(call: () => Promise<T> | T, map: (result: T) => unknown = (result) => result): Promise<unknown> {
  try {
    return map(await call());
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : (error as Error).name;
  }
}

describe("ruling 57 fast path: a Proxy options or query bag is never read as allowing (memory gates)", () => {
  it("restore: allowOrgRehome and an actor from a Proxy's trap never move acme's record to globex", async () => {
    const attempt = async (options: object): Promise<unknown> => {
      const store = new InMemoryMemoryStore();
      const record = await store.put(createMemoryRecord({ ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ACME payroll note" }));
      const bundle = await store.exportSnapshot({ label: "b2c" });
      const records = bundle.records.map((item) => (item.id === record.id ? { ...item, orgId: "globex" } : item));
      const v2 = { ...bundle, records, fingerprintVersion: "sha256-v2" as const };
      const moved: MemorySnapshotBundle = { ...v2, fingerprint: memorySnapshotBundleFingerprint(v2) };
      const result = await outcome(() => store.restoreSnapshot(moved, options as never), () => "restored");
      const org = (await store.list(undefined, { allTenants: true })).find((item) => item.id === record.id)?.orgId;
      return [result, org];
    };
    expect(await attempt({}), CONTROL).toEqual(["MEMORY_SNAPSHOT_ORG_REHOME", "acme"]);
    const shapes = proxies({}, { allowOrgRehome: true, actor: { userId: "mallory" } }, { allowOrgRehome: false });
    const got: Record<string, unknown> = {};
    for (const [shape, options] of Object.entries(shapes)) got[shape] = await attempt(options);
    expect(got).toEqual(Object.fromEntries(Object.keys(shapes).map((shape) => [shape, ["MEMORY_SNAPSHOT_ORG_REHOME", "acme"]])));
  });

  it("list and delete: allTenants and an actor from a Proxy's trap never make { ownerId: \"ada\" } the administrator's", async () => {
    const run = async (options: () => object): Promise<unknown> => {
      const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
      await store.put(createMemoryRecord({ ...base, scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME" }));
      const globex = await store.put(createMemoryRecord({ ...base, scope: "user", ownerId: "ada", orgId: "globex", content: "ADA-GLOBEX" }));
      const listed = await outcome(() => store.list(undefined, options() as never), (records) => records.map((record) => record.content).sort());
      const removed = await outcome(() => store.delete(globex.id, options() as never));
      const kept = (await store.list(undefined, { allTenants: true })).map((record) => record.content).sort();
      return { listed, removed, kept };
    };
    const clean = await run(() => ({ identity: { ownerId: "ada" } }));
    expect(clean, CONTROL).toEqual({ listed: "MEMORY_SCOPE", removed: "MEMORY_SCOPE", kept: ["ADA-ACME", "ADA-GLOBEX"] });
    const got: Record<string, unknown> = {};
    for (const shape of Object.keys(proxies({}, {}, {}))) {
      got[shape] = await run(() => proxies({ identity: { ownerId: "ada" } }, { allTenants: true, actor: { userId: "mallory" } }, { allTenants: false })[shape]!);
    }
    // Read through its descriptors, the Proxy bag names ada's identity as its target does, and no allTenants: the
    // multi-tenant store refuses it as it refuses the control (an owner without an orgId).
    expect(got).toEqual(Object.fromEntries(Object.keys(got).map((shape) => [shape, clean])));
  });

  it("search: includeQuarantined from a Proxy's trap never recalls a quarantined record", async () => {
    const search = async (query: object): Promise<unknown> => {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "global", content: "invoice policy endorsed", tags: [], importance: 0.5 });
      await store.put({ scope: "global", content: "invoice policy quarantined", tags: [], importance: 0.5,
        metadata: { [MEMORY_QUARANTINE_METADATA_KEY]: { quarantined: true } } });
      return outcome(() => store.search(query as never), (hits) => hits.map((hit) => hit.record.content).sort());
    };
    const plain = { text: "invoice policy", scopes: ["global"], limit: 10 };
    expect(await search(plain), CONTROL).toEqual(["invoice policy endorsed"]);
    const shapes = proxies(plain, { includeQuarantined: true }, { includeQuarantined: false });
    const got: Record<string, unknown> = {};
    for (const [shape, query] of Object.entries(shapes)) got[shape] = await search(query);
    expect(got).toEqual(Object.fromEntries(Object.keys(shapes).map((shape) => [shape, ["invoice policy endorsed"]])));
  });
});

describe("verify repair H1: a transparent Proxy's restricting fields still restrict (memory gates)", () => {
  const transparent = <T extends object>(value: T): T => new Proxy(value, {});

  it("single-org list and delete: a Proxy { identity: { ownerId: \"ada\" } } neither lists nor deletes bob's record", async () => {
    const run = async (options: () => object): Promise<unknown> => {
      const store = new InMemoryMemoryStore();
      await store.put(createMemoryRecord({ ...base, scope: "user", ownerId: "ada", content: "ADA-NOTE" }));
      const bob = await store.put(createMemoryRecord({ ...base, scope: "user", ownerId: "bob", content: "BOB-NOTE" }));
      const listed = await outcome(() => store.list(undefined, options() as never), (records) => records.map((record) => record.content).sort());
      const removed = await outcome(() => store.delete(bob.id, options() as never));
      const kept = (await store.list(undefined, { allTenants: true })).map((record) => record.content).sort();
      return { listed, removed, kept };
    };
    const clean = await run(() => ({ identity: { ownerId: "ada" } }));
    expect(clean, CONTROL).toEqual({ listed: ["ADA-NOTE"], removed: false, kept: ["ADA-NOTE", "BOB-NOTE"] });
    expect(await run(() => transparent({ identity: { ownerId: "ada" } }))).toEqual(clean);
    expect(await run(() => transparent({ identity: transparent({ ownerId: "ada" }) }))).toEqual(clean);
  });

  it("search: a transparent Proxy query searches as the plain query, in the store and through a tenant view", async () => {
    const seeded = async (): Promise<InMemoryMemoryStore> => {
      const store = new InMemoryMemoryStore();
      await store.put(createMemoryRecord({ ...base, scope: "user", ownerId: "ada", content: "ada invoice note" }));
      await store.put(createMemoryRecord({ ...base, scope: "user", ownerId: "bob", content: "bob invoice note" }));
      return store;
    };
    const query = { text: "invoice note", scopes: ["user"], ownerId: "ada", limit: 10 };
    const contents = (hits: { record: { content: string } }[]) => hits.map((hit) => hit.record.content).sort();
    const plain = await outcome(async () => (await seeded()).search(query as never), contents);
    expect(plain, CONTROL).toEqual(["ada invoice note"]);
    expect(await outcome(async () => (await seeded()).search(transparent({ ...query }) as never), contents)).toEqual(plain);
    const view = async () => createTenantScopedMemoryStore(await seeded(), { ownerId: "ada" });
    expect(await outcome(async () => (await view()).search({ ...query } as never), contents), CONTROL).toEqual(plain);
    expect(await outcome(async () => (await view()).search(transparent({ ...query }) as never), contents)).toEqual(plain);
  });

  it("tenant view search (verify M1): includeQuarantined from a Proxy's trap never recalls a quarantined record", async () => {
    const seeded = async (): Promise<InMemoryMemoryStore> => {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "global", content: "invoice policy endorsed", tags: [], importance: 0.5 });
      await store.put({ scope: "global", content: "invoice policy quarantined", tags: [], importance: 0.5,
        metadata: { [MEMORY_QUARANTINE_METADATA_KEY]: { quarantined: true } } });
      return store;
    };
    const search = async (query: object): Promise<unknown> =>
      outcome(async () => createTenantScopedMemoryStore(await seeded(), { ownerId: "ada" }).search(query as never), (hits) => hits.map((hit) => hit.record.content).sort());
    const plain = { text: "invoice policy", scopes: ["global"], limit: 10 };
    expect(await search(plain), CONTROL).toEqual(["invoice policy endorsed"]);
    const shapes = proxies(plain, { includeQuarantined: true }, { includeQuarantined: false });
    const got: Record<string, unknown> = {};
    for (const [shape, query] of Object.entries(shapes)) got[shape] = await search(query);
    expect(got).toEqual(Object.fromEntries(Object.keys(shapes).map((shape) => [shape, ["invoice policy endorsed"]])));
  });
});

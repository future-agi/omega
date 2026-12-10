import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { MEMORY_ERASURE_COPY_MAC, captureErasureCopyScope } from "./memory-audit-erasure-copy.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./memory.js";

// Finding P3: the MAC factory is read from the store by an own-property read only. A factory that sits on Object.prototype under
// Symbol.for("omega.memory.erasureCopyMac") (prototype pollution) is never called, never sees erased plaintext, and never changes a verdict.

const ANA = "Ana PROTO_CANARY_1";
const tenants = { a: { orgId: "org-a", ownerId: "owner-a" }, c: { orgId: "org-c", ownerId: "owner-c" } };
const KEY = Symbol.for("omega.memory.erasureCopyMac");
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("the erasure copy MAC factory is read as an own property only", () => {
  it("a factory polluted onto Object.prototype is not called by the scope capture, and the scope holds no MAC", async () => {
    const { store, options } = openMemory();
    const ana = await createTenantScopedMemoryStore(store, tenants.a, options).put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
    const polluted = recordingFactory();
    const copy = await withPollution(polluted.factory, () => captureErasureCopyScope(store, ana.id));
    expect(polluted.calls, "the polluted factory was resolved").toBe(0);
    expect(polluted.seen, "the polluted factory saw plaintext").toEqual([]);
    expect(copy).toBeDefined();
    expect(copy?.mac).toBeUndefined();
    expect(copy?.macOf).toBeUndefined();
  }, 30_000);

  it("a polluted factory never sees erased content and does not flip the verdict of a verified erase (cross-tenant exact-text copy, store without key material)", async () => {
    const baseline = await eraseWithCrossTenantCopy();
    expect(baseline).toMatchObject({ verified: true, auditContentResidual: false }); // a store without key material: an outside copy does not count
    const polluted = recordingFactory();
    const receipt = await withPollution(polluted.factory, () => eraseWithCrossTenantCopy());
    expect(polluted.calls, "the polluted factory was resolved").toBe(0);
    expect(polluted.seen, "the polluted factory saw plaintext").toEqual([]);
    expect(JSON.stringify(polluted.seen)).not.toContain("PROTO_CANARY");
    expect(receipt).toMatchObject({ verified: baseline.verified, auditContentResidual: baseline.auditContentResidual });
    expect(summary(receipt)).toEqual(summary(baseline));
  }, 30_000);

  it("a polluted factory is not used for a plain object store either", async () => {
    const record = { id: "mem_plain", scope: "user", ...tenants.a, content: ANA, tags: [], importance: 0.5 };
    const store = { list: async () => [record] };
    const polluted = recordingFactory();
    const copy = await withPollution(polluted.factory, () => captureErasureCopyScope(store, "mem_plain"));
    expect(polluted.calls).toBe(0);
    expect(polluted.seen).toEqual([]);
    expect(copy).toEqual({ identity: ["user", "org-a", "owner-a", "", "", ""], live: new Map() }); // `live` (v3.2): the other records' places, none here
  }, 30_000);

  it("guard: a factory installed on the store itself is used, and a polluted one beside it is ignored", async () => {
    const own = recordingFactory("own:");
    const record = { id: "mem_own", scope: "user", ...tenants.a, content: ANA, tags: [], importance: 0.5 };
    const store = { list: async () => [record] };
    Object.defineProperty(store, KEY, { value: own.factory });
    const polluted = recordingFactory("polluted:");
    const copy = await withPollution(polluted.factory, () => captureErasureCopyScope(store, "mem_own"));
    expect(polluted.calls).toBe(0);
    expect(polluted.seen).toEqual([]);
    expect(own.calls).toBe(1);
    expect(own.seen).toEqual([ANA]); // the owning store's factory gets the erased content, as before
    expect(copy?.mac).toBe(`own:${ANA}`);
    expect(typeof copy?.macOf).toBe("function");
  }, 30_000);

  it("guard: a keyed file store keeps using its own factory under pollution and still reports an exact-text cross-tenant copy", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-copy-proto-")); dirs.push(dir);
    const options = { tenancy: "multi-tenant" as const };
    const store = new FileMemoryStore(path.join(dir, "memory.json"), options);
    const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
    const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
    await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: ANA } } });
    expect(Object.hasOwn(store, MEMORY_ERASURE_COPY_MAC)).toBe(true);
    const polluted = recordingFactory();
    const receipt = await withPollution(polluted.factory, () => verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 }));
    expect(polluted.calls).toBe(0);
    expect(polluted.seen).toEqual([]);
    expect(receipt).toMatchObject({ verified: false, auditContentResidual: true });
  }, 60_000);
});

function openMemory() {
  const options = { tenancy: "multi-tenant" as const };
  return { store: new InMemoryMemoryStore(options), options };
}

/** Erase Ana's record on a store without key material while another tenant keeps an exact-text copy of the erased content under metadata. */
async function eraseWithCrossTenantCopy() {
  const { store, options } = openMemory();
  const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
  const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
  await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: ANA } } });
  return verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 });
}

/** The verdict fields of a receipt, without the ids and times that differ between two runs. */
function summary(receipt: object): Record<string, unknown> {
  const { verified, auditContentResidual, auditResidual, found, deleted } = receipt as Record<string, unknown>;
  return { verified, auditContentResidual, auditResidual, found, deleted };
}

/** A factory that records every call and every text its MAC function receives; its MAC function answers one constant, so it would match any copy. */
function recordingFactory(prefix = "") {
  const state = { calls: 0, seen: [] as string[], factory: undefined as unknown as () => Promise<(text: string) => string> };
  state.factory = async () => { state.calls += 1; return (text: string) => { state.seen.push(text); return prefix === "" ? "poisoned-mac" : `${prefix}${text}`; }; };
  return state;
}

/** Run `body` with `factory` installed on Object.prototype under the MAC key, and always remove it. */
async function withPollution<T>(factory: unknown, body: () => Promise<T>): Promise<T> {
  Object.defineProperty(Object.prototype, KEY, { value: factory, configurable: true, writable: true, enumerable: false });
  try { return await body(); } finally { delete (Object.prototype as Record<symbol, unknown>)[KEY]; }
}

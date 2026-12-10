import { createHash, createHmac } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { ERASURE_COPY_MATCH_LABEL, MEMORY_ERASURE_COPY_MAC, captureErasureCopyScope, type ErasureCopyScope } from "./stores/memory-audit-erasure-copy.js";
import { memoryOperationHasErasureContent, memoryOperationHasErasureResidual } from "./stores/memory-audit-erasure.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryOperation } from "./stores/memory.js";

// fi-security amendment to ruling 53fc2a45: the value that matches a copy outside the erased record's tenant and scope is a keyed MAC
// (HMAC under the store's key material, with its own purpose label), never a plain hash; a store without key material keeps no
// content-derived value; the cross-tenant comparison compares MACs and no clear text.

const ANA = "Ana ERASURE_CANARY_1";
const PLANT = "Cy writes different text ERASURE_CANARY_3";
const tenants = { a: { orgId: "org-a", ownerId: "owner-a" }, c: { orgId: "org-c", ownerId: "owner-c" } };
/** Every common unkeyed digest of `text`: hex (both cases) and base64 of sha256, sha1 and md5. */
const unkeyedDigests = (text: string): string[] => ["sha256", "sha1", "md5"].flatMap((algorithm) => {
  const digest = createHash(algorithm).update(text, "utf8").digest();
  return [digest.toString("hex"), digest.toString("hex").toUpperCase(), digest.toString("base64"), digest.toString("base64url")];
});
const at = "2026-11-22T00:00:00.000Z";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function openFile(encryption?: false) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-copy-mac-")); dirs.push(dir);
  const options = { tenancy: "multi-tenant" as const };
  return { dir, options, store: new FileMemoryStore(path.join(dir, "memory.json"), encryption === false ? { ...options, encryption } : options) };
}
const macOf = async (store: object, text: string): Promise<unknown> => {
  const factory = (store as Record<symbol, (() => Promise<((text: string) => unknown) | undefined>) | undefined>)[MEMORY_ERASURE_COPY_MAC];
  return (await factory?.call(store))?.(text);
};

describe("the copy-match value of a keyed store", () => {
  it("is a keyed MAC: not sha256, sha1, md5 or a label-only HMAC of the content", async () => {
    const { store, options } = await openFile();
    await createTenantScopedMemoryStore(store, tenants.a, options).put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 }); // the first write resolves the data key
    const mac = await macOf(store, ANA);
    expect(mac).toMatch(/^[0-9a-f]{64}$/);
    for (const form of unkeyedDigests(ANA)) expect(mac).not.toBe(form);
    for (const label of [ERASURE_COPY_MATCH_LABEL, "omega.memory.tombstone-repair-id.v1"]) {
      expect(mac).not.toBe(createHmac("sha256", label).update(ANA).digest("hex"));
      expect(mac).not.toBe(createHmac("sha256", Buffer.from(createHmac("sha256", label).update(ERASURE_COPY_MATCH_LABEL).digest())).update(ANA).digest("hex"));
    }
    const other = await openFile();
    await createTenantScopedMemoryStore(other.store, tenants.a, other.options).put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
    expect(await macOf(other.store, ANA)).not.toBe(mac); // another store's key gives another value
  });

  it("is held by the erase only: no file of the store holds it, or a plain hash, after the erase", async () => {
    const { store, dir, options } = await openFile();
    const view = createTenantScopedMemoryStore(store, tenants.a, options);
    const ana = await view.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
    const mac = String(await macOf(store, ANA));
    expect(await verifiablyDeleteMemory(view, ana.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    const forms = [mac, ...unkeyedDigests(ANA)];
    for (const name of await readdir(dir)) {
      const bytes = (await readFile(path.join(dir, name))).toString("latin1");
      for (const form of forms) expect(bytes, `${name} holds a content-derived value`).not.toContain(form);
    }
  });

  it("the captured scope holds ids and a MAC, no content", async () => {
    const { store, options } = await openFile();
    const ana = await createTenantScopedMemoryStore(store, tenants.a, options).put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
    const copy = await captureErasureCopyScope(store, ana.id);
    expect(copy?.mac).toBe(await macOf(store, ANA));
    expect(JSON.stringify(copy)).not.toContain("ERASURE_CANARY");
    for (const form of unkeyedDigests(ANA)) expect(JSON.stringify(copy)).not.toContain(form);
  });
});

describe("a store without key material keeps no content-derived value", () => {
  it("answers no MAC, and the captured scope holds none", async () => {
    const plain = await openFile(false);
    const memory = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    for (const [store, options] of [[plain.store, plain.options], [memory, { tenancy: "multi-tenant" as const }]] as const) {
      const ana = await createTenantScopedMemoryStore(store, tenants.a, options).put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
      expect(await macOf(store, ANA)).toBeUndefined();
      const copy = await captureErasureCopyScope(store, ana.id);
      expect(copy).toBeDefined();
      expect(copy?.mac).toBeUndefined();
      expect(copy?.macOf).toBeUndefined();
    }
  });
});

describe("the predicate compares MACs across tenants, never clear text", () => {
  const entry = (owner: { orgId: string; ownerId: string }, content: string): MemoryOperation => ({ id: "memop_1", kind: "record.put", createdAt: at, memoryId: "mem_other",
    after: { id: "mem_other", scope: "user", ...owner, content: "a note", tags: [], metadata: { plant: { id: "mem_ana", content } } } as never });
  const inScope = ["user", "org-a", "owner-a", "", "", ""] as const;

  it("an entry outside the erased tenant is compared by the store's MAC of its text", () => {
    const macOfSpy = vi.fn((text: string) => `mac:${text}`);
    const copy: ErasureCopyScope = { identity: inScope, mac: "mac:erased", macOf: macOfSpy };
    expect(memoryOperationHasErasureResidual(entry(tenants.c, PLANT), "mem_ana", undefined, copy)).toBe(false);
    expect(macOfSpy).toHaveBeenCalledTimes(1);
    expect(macOfSpy).toHaveBeenCalledWith(PLANT);
    expect(memoryOperationHasErasureContent(entry(tenants.c, "erased"), "mem_ana", undefined, copy)).toBe(true);
    expect(Object.keys(copy).sort()).toEqual(["identity", "mac", "macOf"]); // the scope holds no content to compare as text
  });

  it("an entry inside the erased tenant and scope counts without a comparison", () => {
    const macOfSpy = vi.fn(() => "mac:other");
    const copy: ErasureCopyScope = { identity: inScope, mac: "mac:erased", macOf: macOfSpy };
    expect(memoryOperationHasErasureResidual(entry(tenants.a, PLANT), "mem_ana", undefined, copy)).toBe(true);
    expect(macOfSpy).not.toHaveBeenCalled();
  });

  it("an outside copy whose content cannot be compared is counted, and the check does not throw", () => {
    const copy: ErasureCopyScope = { identity: inScope, mac: "mac:erased", macOf: (text: string) => `mac:${text}` };
    const unreadable = entry(tenants.c, "x");
    ((unreadable.after as Record<string, unknown>).metadata as { plant: { content: unknown } }).plant.content = 10n; // JSON.stringify throws on a BigInt
    expect(memoryOperationHasErasureResidual(unreadable, "mem_ana", undefined, copy)).toBe(true);
  });

  it("without a MAC an outside entry does not count, and an unscoped call counts every copy as before", () => {
    expect(memoryOperationHasErasureResidual(entry(tenants.c, ANA), "mem_ana", undefined, { identity: inScope })).toBe(false);
    expect(memoryOperationHasErasureResidual(entry(tenants.c, PLANT), "mem_ana")).toBe(true);
  });
});

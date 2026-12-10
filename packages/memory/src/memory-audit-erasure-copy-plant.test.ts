import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConnector, type MemoryStore } from "./stores/memory.js";

// fi-security ruling 53fc2a45: a content copy planted by another tenant or scope cannot keep a victim's verified erase unverified, while a
// derived copy inside the erased record's own tenant and scope is still found. Outside that tenant and scope a copy counts only when it
// matches a keyed MAC of the erased content (a store with key material); a store without key material keeps no content-derived value, so
// there only the in-scope rule applies.

const ANA = "Ana ERASURE_CANARY_1";
const OTHER = "Cy writes different text ERASURE_CANARY_3";
const tenants = { a: { orgId: "org-a", ownerId: "owner-a" }, b: { orgId: "org-b", ownerId: "owner-b" }, c: { orgId: "org-c", ownerId: "owner-c" } };
const agentA = { ...tenants.a, agentId: "agent-a" }; // the same tenant, which can also read and write its agent scope

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

/** Every common unkeyed digest of `text`: hex (both cases) and base64 of sha256, sha1 and md5. */
const unkeyedDigests = (text: string): string[] => ["sha256", "sha1", "md5"].flatMap((algorithm) => {
  const digest = createHash(algorithm).update(text, "utf8").digest();
  return [digest.toString("hex"), digest.toString("hex").toUpperCase(), digest.toString("base64"), digest.toString("base64url")];
});

type Kind = "memory" | "file-keyed" | "file-plain";
async function open(kind: Kind) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-copy-plant-")); dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const options = { tenancy: "multi-tenant" as const };
  const store = kind === "memory" ? new InMemoryMemoryStore(options) : new FileMemoryStore(file, kind === "file-plain" ? { ...options, encryption: false } : options);
  return { store, dir, options };
}

function administrator(store: MemoryConnector): MemoryStore {
  return new Proxy(store as MemoryStore, { get(inner, key) {
    if (key === "list") return (scope: Parameters<MemoryStore["list"]>[0]) => inner.list(scope, { allTenants: true });
    if (key === "delete") return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) => inner.delete(id, { ...opts, allTenants: true, actor: { userId: "fixture-administrator" } });
    const value = Reflect.get(inner, key); return typeof value === "function" ? value.bind(inner) : value;
  } });
}

// A store with key material compares copies outside the erased record's tenant and scope by a keyed MAC. The in-memory store and an
// `encryption: false` file keep no content-derived value.
const keyed = (kind: Kind) => kind === "file-keyed";
const boundaries = (kind: Kind) => (kind === "memory" ? ["tenant"] : ["tenant", "administrator"]) as readonly ("tenant" | "administrator")[]; // the file store's administrator view is the one with its own file check

for (const kind of ["memory", "file-keyed", "file-plain"] as const) {
  for (const boundary of boundaries(kind)) {
    describe(`${kind} store, ${boundary} erase: content copies of the erased id`, () => {
      it("a cross-tenant plant with different text does not keep the erase unverified", async () => {
        const { store, options } = await open(kind);
        const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
        const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
        await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: OTHER } } });

        const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
        expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
        expect(JSON.stringify(receipt)).not.toContain("ERASURE_CANARY");
      });

      it("a cross-scope plant of the same tenant with different text does not keep the erase unverified", async () => {
        const { store, options } = await open(kind);
        const viewA = createTenantScopedMemoryStore(store, agentA, options);
        const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
        await viewA.put({ ...agentA, scope: "agent", content: "An agent note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: OTHER } } });

        const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
        expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
      });

      it("a plant that names the erased record's own tenant and scope in its own fields is judged by the record it sits in", async () => {
        const { store, options } = await open(kind);
        const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
        const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
        await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, scope: "user", ...tenants.a, content: OTHER } } });

        const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
        expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
      });

      it("a derived copy in a record of the same tenant and scope that carries one more id is still found", async () => {
        const { store, options } = await open(kind);
        const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewAgent = createTenantScopedMemoryStore(store, agentA, options);
        const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
        await viewAgent.put({ ...agentA, scope: "user", content: "A summary of Ana", tags: [], importance: 0.5, metadata: { derived: { id: ana.id, content: `${ANA} (summary)` } } });

        const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
        expect(receipt).toMatchObject({ verified: false, auditContentResidual: true });
      });

      it(keyed(kind) ? "a cross-tenant exact-text copy keeps the erase unverified and is reported" : "a cross-tenant exact-text copy does not count on a store without key material", async () => {
        const { store, options } = await open(kind);
        const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
        const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
        await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: ANA } } });

        const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
        if (keyed(kind)) expect(receipt).toMatchObject({ verified: false, auditContentResidual: true });
        else expect(receipt).toMatchObject({ verified: true, auditContentResidual: false });
        expect(JSON.stringify(receipt)).not.toContain("ERASURE_CANARY");
      });

      it("an in-scope derived copy of the erased content is still found", async () => {
        const { store, options } = await open(kind);
        const viewA = createTenantScopedMemoryStore(store, tenants.a, options);
        const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
        await viewA.put({ ...tenants.a, scope: "user", content: "A summary of Ana", tags: [], importance: 0.5, metadata: { derived: { id: ana.id, content: `${ANA} (summary)` } } });

        const receipt = await verifiablyDeleteMemory(boundary === "administrator" ? administrator(store) : viewA, ana.id, { verifyAttempts: 1 });
        expect(receipt).toMatchObject({ verified: false, auditContentResidual: true });
        expect(JSON.stringify(receipt)).not.toContain("ERASURE_CANARY");
      });
    });
  }
}

describe("a store without key material keeps no content-derived value after an erase", () => {
  it("file store with encryption: false: no file holds sha256, sha1 or md5 of the erased content", async () => {
    const { store, dir, options } = await open("file-plain");
    const viewA = createTenantScopedMemoryStore(store, tenants.a, options), viewC = createTenantScopedMemoryStore(store, tenants.c, options);
    const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
    await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: OTHER } } });
    expect(await verifiablyDeleteMemory(viewA, ana.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });

    const forms = unkeyedDigests(ANA);
    for (const name of await readdir(dir)) {
      const bytes = (await readFile(path.join(dir, name))).toString("latin1");
      for (const form of forms) expect(bytes, `${name} holds a digest of the erased content`).not.toContain(form);
    }
  });
});

describe("a file store that seals a plaintext file when it erases", () => {
  it("still compares a cross-tenant exact-text copy by keyed MAC, though its key was not resolved before the erase", async () => {
    const { store: plain, dir, options } = await open("file-plain");
    const viewA = createTenantScopedMemoryStore(plain, tenants.a, options), viewC = createTenantScopedMemoryStore(plain, tenants.c, options);
    const ana = await viewA.put({ ...tenants.a, scope: "user", content: ANA, tags: [], importance: 0.5 });
    await viewC.put({ ...tenants.c, scope: "user", content: "Cy keeps a plain note", tags: [], importance: 0.5, metadata: { plant: { id: ana.id, content: ANA } } });

    const sealed = new FileMemoryStore(path.join(dir, "memory.json"), { ...options, migratePlaintext: true });
    const receipt = await verifiablyDeleteMemory(createTenantScopedMemoryStore(sealed, tenants.a, options), ana.id, { verifyAttempts: 1 });
    expect(receipt).toMatchObject({ verified: false, auditContentResidual: true });
  });
});

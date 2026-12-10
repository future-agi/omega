/**
 * A scope or tenant id that is not a primitive, in core's stores (S4b, ruling 58 repair; the q16 check's H1). In
 * `"multi-tenant"`, `SqliteMemoryStore` and `VertexVectorSearchMemoryStore` refuse a `put` whose scope is a boxed
 * `String("global")`, or an object whose `toJSON` (or `toString`) returns `"global"`, with `MemoryScopeError`
 * (`operation: "put"`) before they write, naming an `orgId` or not, through the gate's one boundary
 * (`memoryTenantPrimitive`); so does a tenant id that is not a primitive, and a list, search or delete whose identity or
 * query names one. At 5d407f756 these stores already refused the scope variants, with their record check's plain `Error`;
 * an `org` record whose `ownerId` was a boxed `String` was written. `"single-org"` is unchanged.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { MemoryScopeError, type MemoryScopeIdentity, type MemoryStore, type MemoryTenancy } from "@omega/memory/stores";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-core-put-scope-primitive-"));
  dirs.push(dir);
  return join(dir, name);
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const refusal = (operation: string) => ({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation });
const record = (scope: unknown, orgId?: string): RecordInput =>
  ({ scope, ...(orgId !== undefined ? { orgId } : {}), content: `a handbook line from ${orgId ?? "no org"}: invoices close on Fridays`, tags: ["handbook"], importance: 0.5 }) as unknown as RecordInput;
const VARIANTS: ReadonlyArray<readonly [string, () => unknown]> = [
  ['new String("global")', () => new String("global")],
  ['an object whose toJSON returns "global"', () => ({ toJSON: () => "global" })],
  ['an object whose toString returns "global"', () => ({ toString: () => "global" })]
];
const PUTS: ReadonlyArray<readonly [string, () => RecordInput]> = [
  ...VARIANTS.flatMap(([label, make]) => [[`scope ${label}, orgId "acme"`, () => record(make(), "acme")] as const, [`scope ${label}, no orgId`, () => record(make())] as const]),
  ['an org record whose ownerId is new String("ada")', () => ({ scope: "org", orgId: "acme", ownerId: new String("ada"), content: "acme's note", tags: [], importance: 0.5 }) as unknown as RecordInput]
];
const orgBQuery = { text: "handbook invoices fridays", scopes: ["global" as const], ownerId: "bob", orgId: "globex", limit: 10 };

interface Opener {
  readonly name: string;
  open(tenancy?: MemoryTenancy): Promise<MemoryStore>;
}
const OPENERS: readonly Opener[] = [
  { name: "SqliteMemoryStore", open: async (tenancy) => SqliteMemoryStore.open(scratchFile("memory.db"), tenancy === undefined ? {} : { tenancy }) },
  {
    name: "VertexVectorSearchMemoryStore (fake service)",
    async open(tenancy) {
      const fake = createVertexVectorSearchFakeService();
      return VertexVectorSearchMemoryStore.open({
        indexName: fake.indexName,
        endpointName: fake.endpointName,
        deployedIndexId: fake.deployedIndexId,
        queryBaseUrl: fake.queryBaseUrl,
        vectorDimensions: fake.dimensions,
        transport: fake.transport,
        embedder: null,
        ...(tenancy === undefined ? {} : { tenancy })
      });
    }
  }
];
const holds = async (store: MemoryStore) => (await store.list(undefined, { allTenants: true })).map((held) => held.content).sort();

describe.each(OPENERS)("$name", (opener) => {
  it("multi-tenant: each variant throws MemoryScopeError (put) before the store writes; nothing is held, org B reads nothing", async () => {
    const store = await opener.open("multi-tenant");
    for (const [label, make] of PUTS) {
      await expect(store.put(make()), label).rejects.toMatchObject(refusal("put"));
    }
    expect(await holds(store)).toEqual([]);
    expect(await store.search(orgBQuery)).toEqual([]);
  });

  it("multi-tenant: an identity or query id that is not a primitive is refused (list, search, delete) before the store is read", async () => {
    const store = await opener.open("multi-tenant");
    const acme = await store.put({ scope: "org", orgId: "acme", content: "acme's note", tags: [], importance: 0.5 });
    for (const identity of [{ orgId: new String("acme") }, { ownerId: new String("ada"), orgId: "acme" }] as unknown as MemoryScopeIdentity[]) {
      await expect(store.list(undefined, { identity })).rejects.toMatchObject(refusal("list"));
      await expect(store.search({ text: "note", scopes: ["org"], ...identity })).rejects.toMatchObject(refusal("search"));
      await expect(store.delete(acme.id, { identity })).rejects.toMatchObject(refusal("delete"));
    }
    expect(await holds(store)).toEqual(["acme's note"]);
  });

  it("single-org (left out or given): each variant is the boundary's TypeError before the record check (S4c repair: at c32ced013 the record check's own Error, or SQLite's binding error)", async () => {
    for (const tenancy of [undefined, "single-org"] as const) {
      const store = await opener.open(tenancy);
      for (const [label, make] of PUTS) {
        const error = await store.put(make()).then(() => undefined, (thrown: unknown) => thrown);
        expect(error, `${String(tenancy)} ${label}`).toBeInstanceOf(TypeError);
        expect(error, `${String(tenancy)} ${label}`).not.toBeInstanceOf(MemoryScopeError);
        expect((error as Error).message, `${String(tenancy)} ${label}`).toMatch(/^A memory put compares this record's (scope|ownerId) as a string; it was given an object\.$/);
      }
      expect(await holds(store), String(tenancy)).toEqual([]);
    }
  });
});

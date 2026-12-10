// The no-proto-reads gate found `record.ownerId` / `record.orgId` read without an own-property
// check where a tenant delete's redaction grant is bound (tenant-redaction-authority.ts:40). If Object.prototype carries
// an `ownerId`, a record with no owner of its own binds the grant to that polluted value, and the grant then accepts a
// lifecycle whose operation snapshots claim that owner (an ownership rewrite that should revoke it).
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryOperation } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { guardedTenantRedaction, tenantRedactionSource } from "./tenant-redaction-authority.js";

const createdAt = "2026-01-01T00:00:00.000Z";
const record = { id: "r1", scope: "workspace", orgId: "acme", workspaceId: "w1", content: "Deploy freeze on Fridays.", tags: [], importance: 0.5, createdAt, updatedAt: createdAt } as unknown as MemoryRecord;

/** A connector store (isMemoryConnector) exposing the guarded read, as core's SQLite store does. */
function fakeConnector(history: MemoryOperation[]) {
  let live = true;
  let operations = [...history];
  const stub = async () => { throw new Error("not used"); };
  const store = {
    put: stub, search: stub, list: stub, delete: stub, describe: stub, createBlock: stub, listBlocks: stub, project: stub,
    snapshot: stub, exportSnapshot: stub, restoreSnapshot: stub,
    [guardedTenantRedaction]: { read: (_id: string) => ({ record: live ? record : undefined, operations }) }
  };
  const deleteIt = () => {
    live = false;
    operations = [...operations, { id: "op-delete", kind: "record.delete", memoryId: "r1", createdAt } as MemoryOperation];
    return operations;
  };
  return { store, deleteIt };
}

async function grantAfterDelete(history: MemoryOperation[]) {
  const { store, deleteIt } = fakeConnector(history);
  const source = tenantRedactionSource(store as never, {} as never, { orgId: "acme", workspaceId: "w1" }, "single-org");
  expect(source).toBeDefined();
  const finish = await source!.capture("r1", record);
  const operations = deleteIt();
  const grant = await finish();
  expect(grant).toBeDefined();
  return grant!(undefined, operations);
}

const rewrittenOwner = [{ id: "op-put", kind: "record.put", memoryId: "r1", createdAt, after: { id: "r1", ownerId: "mallory", orgId: "acme" } }] as unknown as MemoryOperation[];

afterEach(() => { delete (Object.prototype as Record<string, unknown>).ownerId; });

describe("the tenant redaction grant binds to the record's OWN owner and org", () => {
  it("a history whose snapshot names another owner revokes the grant (control, no pollution)", async () => {
    expect(await grantAfterDelete(rewrittenOwner)).toBe(false);
  });

  it("an Object.prototype ownerId does not become the record's owner", async () => {
    Object.defineProperty(Object.prototype, "ownerId", { value: "mallory", configurable: true, writable: true, enumerable: false });
    expect(await grantAfterDelete(rewrittenOwner)).toBe(false);
  });

  it("a history that only ever named the record's own org and no owner keeps the grant (positive control)", async () => {
    const own = [{ id: "op-put", kind: "record.put", memoryId: "r1", createdAt, after: { id: "r1", orgId: "acme" } }] as unknown as MemoryOperation[];
    expect(await grantAfterDelete(own)).toBe(true);
  });
});

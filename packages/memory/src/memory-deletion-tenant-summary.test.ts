import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { memoryDeletionReceiptToJson, summarizeMemoryDeletionReceipt, verifiablyDeleteMemory } from "./memory-deletion.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryTenancy } from "./stores/memory.js";

// The human summary of an erasure receipt. A tenant view that may not delete an id gets memsec5's fail-closed receipt
// (memory-tenant-link-erasure.test.ts: found, deleted and verified false, auditContentResidual true); its summary is
// one plain line, the same for an unknown and another tenant's id, and no summary prints an absent sha256.
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const identity = { ownerId: "ada", orgId: "acme" };
const input = { scope: "user" as const, ownerId: "ada", content: "Ada's private fact.", tags: [], importance: 0.5 };
const now = () => "2026-10-31T00:00:00.000Z";
const REFUSED = "NOT erased · this tenant may delete no record with this id, so nothing was erased · this tenant's view cannot verify erasure for this id";
// The receipt's JSON keys for an id that was not found, in order. Unchanged by the summary.
const ABSENT_KEYS = ["protocol", "recordId", "deletedAt", "found", "deleted", "cascadedLinkIds", "danglingLinkIds", "auditEntriesRedacted", "auditContentResidual", "physicalResidual", "verified"];

for (const tenancy of ["single-org", "multi-tenant"] satisfies MemoryTenancy[]) {
  describe.each(["in-memory", "file"])(`tenant-refused erasure summary (${tenancy}, %s)`, (backend) => {
    async function open() {
      if (backend === "in-memory") return new InMemoryMemoryStore({ tenancy });
      const dir = await mkdtemp(path.join(tmpdir(), "omega-tenant-summary-"));
      dirs.push(dir);
      return new FileMemoryStore(path.join(dir, "memory.json"), { tenancy });
    }

    it("prints one plain line for a foreign and an unknown id, byte-identical apart from the id, and keeps the receipt", async () => {
      const store = await open();
      const foreign = await store.put({ ...input, orgId: "globex" });
      const view = createTenantScopedMemoryStore(store, identity);
      const lines: string[] = [];
      const receipts: unknown[] = [];
      for (const id of [foreign.id, "mem_never_seen"]) {
        const receipt = await verifiablyDeleteMemory(view, id, { now });
        const json = memoryDeletionReceiptToJson(receipt);
        expect(Object.keys(json)).toEqual(ABSENT_KEYS);
        expect(json).toMatchObject({ found: false, deleted: false, verified: false, auditContentResidual: true, auditEntriesRedacted: 0, cascadedLinkIds: [], danglingLinkIds: [], physicalResidual: false });
        const line = summarizeMemoryDeletionReceipt(receipt);
        expect(line).toBe(`memory ${id} ${REFUSED}`);
        expect(line).not.toMatch(/undefined|sha256=|AUDIT RESIDUAL|VERIFY FAILED/);
        lines.push(line.split(id).join("<id>"));
        receipts.push(JSON.parse(JSON.stringify(json).split(id).join("<id>")));
      }
      expect(lines[0]).toBe(lines[1]);
      expect(receipts[0]).toEqual(receipts[1]);
      expect(await store.list(undefined, { identity: { ...identity, orgId: "globex" } })).toEqual([foreign]);
    });

    it("still erases and verifies a record the tenant owns, and prints the keyed digest only when the store has a data key", async () => {
      const store = await open();
      const own = await store.put({ ...input, orgId: "acme" });
      const receipt = await verifiablyDeleteMemory(createTenantScopedMemoryStore(store, identity), own.id, { now });
      expect(receipt).toMatchObject({ found: true, deleted: true, verified: true, auditContentResidual: false });
      const digest = backend === "file" ? " · sha256=[0-9a-f]{12}…" : ""; // a file store seals with a data key; an in-memory store has none, so its receipt has no digest
      expect(summarizeMemoryDeletionReceipt(receipt)).toMatch(new RegExp(`^memory ${own.id} erased${digest} · links cascaded=0 · audit redacted=\\d+ · verified ✓$`));
    });
  });
}

describe("tenant-refused erasure summary for a shared record", () => {
  it("a global record the tenant sees but may not delete gets the same line, without its sha256", async () => {
    const store = new InMemoryMemoryStore();
    const shared = await store.put({ scope: "global", content: "Office hours are 9 to 5.", tags: [], importance: 0.5 });
    const receipt = await verifiablyDeleteMemory(createTenantScopedMemoryStore(store, identity), shared.id, { now, verifyAttempts: 1 });
    expect(receipt).toMatchObject({ found: true, deleted: false, verified: false, auditContentResidual: true });
    expect(receipt.contentSha256, "an in-memory store has no data key, so no digest").toBeUndefined();
    expect(summarizeMemoryDeletionReceipt(receipt)).toBe(`memory ${shared.id} ${REFUSED}`);
    expect(await store.list()).toEqual([shared]);
  });
});

describe("erasure summary without a tenant view", () => {
  it("never prints an absent sha256", async () => {
    const store = new InMemoryMemoryStore();
    const receipt = await verifiablyDeleteMemory(store, "mem_never_seen", { now, redactAuditContent: false });
    expect(receipt).toMatchObject({ found: false, deleted: false, verified: false, auditContentResidual: true });
    expect(summarizeMemoryDeletionReceipt(receipt)).toBe("memory mem_never_seen NOT erased · links cascaded=0 · audit redacted=0 · AUDIT RESIDUAL ⚠ · VERIFY FAILED ✗");
  });

  it("says for an absent id only what was looked for, not that its text is erased", async () => {
    const receipt = await verifiablyDeleteMemory(new InMemoryMemoryStore(), "mem_never_seen", { now });
    expect(summarizeMemoryDeletionReceipt(receipt)).toBe("memory mem_never_seen not found (already absent) — nothing found under this id; a copy of its text in another record may not show here");
  });
  it("gives the counts when the erase after a plain delete still finds the text in the operation log", async () => {
    const store = new InMemoryMemoryStore();
    const record = await store.put({ scope: "session", sessionId: "s1", content: "The dog eats at seven.", tags: [], importance: 0.5 });
    await store.delete(record.id);
    expect(JSON.stringify(await store.listOperations())).toContain("The dog eats at seven.");
    const receipt = await verifiablyDeleteMemory(store, record.id, { now });
    expect(receipt).toMatchObject({ found: false, deleted: false, verified: true });
    expect(receipt.auditEntriesRedacted).toBeGreaterThan(0);
    expect(JSON.stringify(await store.listOperations())).not.toContain("The dog eats at seven.");
    expect(summarizeMemoryDeletionReceipt(receipt)).toBe(`memory ${record.id} not found (already absent) — links cascaded=0 · audit redacted=${receipt.auditEntriesRedacted}; a copy of its text in another record may not show here`);
    expect(summarizeMemoryDeletionReceipt(await verifiablyDeleteMemory(store, record.id, { now }))).toContain("nothing found under this id");
  });
});

/**
 * The `record.delete` audit entry an authorised absent-id erase writes (`tombstoneAbsentIdInLock`) joins the store's set of
 * tombstone audit-entry ids in the same locked write (fi-security ruling, Part 2 item 4), so a later erase of the id keeps
 * the entry's audit fields as it keeps those of any tombstone entry the store wrote.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { MEMORY_TOMBSTONE_AUDIT_ENTRY_IDS } from "./stores/memory-audit-erasure.js";
import { FileMemoryStore } from "./stores/memory.js";
import type { MemoryOperation } from "./types.js";

const NO_LEGS = { embedder: null } as const;
const ABSENT = "mem_ana_never_held";
const ADMIN = { allTenants: true, actor: { userId: "cy-admin" } } as const;
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-absent-audit-set-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
const auditIds = async (store: FileMemoryStore): Promise<ReadonlySet<string>> =>
  await (store as unknown as Record<symbol, () => Promise<ReadonlySet<string>>>)[MEMORY_TOMBSTONE_AUDIT_ENTRY_IDS]!();
const deleteEntries = async (store: FileMemoryStore): Promise<MemoryOperation[]> =>
  (await store.listOperations()).filter((operation) => operation.kind === "record.delete" && operation.memoryId === ABSENT);

describe("an authorised absent-id erase records its audit entry in the store's tombstone audit-entry set", () => {
  for (const [label, tenancy, options] of [
    ["single-org, unscoped", undefined, { redactContent: true, actor: { userId: "bo-dpo" } }],
    ["multi-tenant, allTenants", "multi-tenant", { redactContent: true, ...ADMIN }]
  ] as const) {
    it(`${label}: the entry id joins the set in the same write, and a later erase keeps its audit fields`, async () => {
      const file = await filePath();
      const store = new FileMemoryStore(file, { ...NO_LEGS, ...(tenancy === undefined ? {} : { tenancy }) });
      expect(await store.delete(ABSENT, options)).toBe(false);
      const [entry] = await deleteEntries(new FileMemoryStore(file, NO_LEGS));
      expect(entry).toBeDefined();
      // The same locked write: a store object that did not make the call reads the set from the document.
      const reader = new FileMemoryStore(file, { ...NO_LEGS, ...(tenancy === undefined ? {} : { tenancy }) });
      expect([...(await auditIds(reader))]).toContain(entry!.id);
      const before = { actorUserId: entry!.actorUserId, metadata: entry!.metadata };
      // A later erase of the id: the full erase on the single-org store; the operation-log erase, as the administrator, on the other.
      if (tenancy === undefined) await verifiablyDeleteMemory(reader, ABSENT, { verifyAttempts: 1 });
      else await reader.redactMemoryOperations(ABSENT, ADMIN);
      const [kept] = await deleteEntries(new FileMemoryStore(file, NO_LEGS));
      expect(kept?.id).toBe(entry!.id);
      expect({ actorUserId: kept?.actorUserId, metadata: kept?.metadata }).toEqual(before);
    });
  }
});

/**
 * The mixed-version window of the tombstone audit-entry set (fi-security ruling, Part 2 item 5(b)).
 *
 * A writer of the previous release on the same file drops the document's `tombstoneAuditEntryIds` key (or keeps part of it).
 * A current writer that re-reads such a file keeps every id still listed and does not bring back redacted content; with the set
 * missing, a later erase redacts the store's tombstone audit entries as any other entry (it fails toward redaction) and no export
 * carries what it redacted.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const ERASURE_CANARY = "Ana's locker combination is 31-07-22";
const KEY = "tombstoneAuditEntryIds";
const CLEAR = { embedder: null, encryption: false } as const;
const base = { scope: "workspace" as const, workspaceId: "w", tags: [], importance: 0.5, metadata: {} };
const admin = { reason: "decay-eviction", actor: { userId: "cy-admin" } };
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mixed-version-set-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
type Document = Record<string, unknown> & { operations: Array<Record<string, unknown>> };
const readDocument = async (file: string) => JSON.parse(await readFile(file, "utf8")) as Document;

/** Three parked records (Ana, Bo, Cy) and the erase of Ana's: four tombstone audit entries in the set. */
async function threeParkedOneErased(file: string) {
  const store = new FileMemoryStore(file, CLEAR);
  const ids: string[] = [];
  for (const name of ["Ana", "Bo", "Cy"]) {
    const record = await store.put({ ...base, content: `${name}: ${ERASURE_CANARY}` });
    await store.tombstone(record.id, admin);
    ids.push(record.id);
  }
  expect(await verifiablyDeleteMemory(store, ids[0]!, { verifyAttempts: 1 })).toMatchObject({ verified: true });
  const entryIds = ((await readDocument(file))[KEY] as string[]);
  expect(entryIds).toHaveLength(4); // the three tombstones' entries and the erase's own record.delete entry

  return { store, ids, entryIds };
}

describe("a current writer re-reading a file a previous-release writer rewrote", () => {
  for (const [label, keep] of [["the set dropped", undefined], ["the set partial", 1]] as const) {
    it(`${label}: every remaining id is kept and no redacted content comes back`, async () => {
      const file = await filePath();
      const { entryIds } = await threeParkedOneErased(file);
      const document = await readDocument(file);
      const remaining = keep === undefined ? [] : entryIds.slice(keep, keep + 1);
      if (keep === undefined) delete document[KEY];
      else document[KEY] = remaining;
      await writeFile(file, JSON.stringify(document));
      const current = new FileMemoryStore(file, CLEAR);
      await current.put({ ...base, content: "Bo's note from the current writer" });
      const after = await readDocument(file);
      expect(after[KEY] ?? []).toEqual(remaining);
      expect(JSON.stringify(after)).not.toContain(`Ana: ${ERASURE_CANARY}`);
    });
  }
});

describe("with the set missing, an erase redacts the store's tombstone audit entries", () => {
  it("the planted content is redacted and no export carries it", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, CLEAR);
    const record = await store.put({ ...base, content: "Bo's parked note" });
    await store.tombstone(record.id, admin);
    const document = await readDocument(file);
    delete document[KEY]; // the previous-release writer's rewrite
    const entry = document.operations.find((operation) => operation.kind === "record.delete" && operation.memoryId === record.id)!;
    entry["before"] = { content: ERASURE_CANARY };
    (entry["metadata"] as Record<string, unknown>)["extra"] = ERASURE_CANARY;
    await writeFile(file, JSON.stringify(document));
    const current = new FileMemoryStore(file, CLEAR);
    expect(await verifiablyDeleteMemory(current, record.id, { verifyAttempts: 1 })).toMatchObject({ verified: true });
    expect(await readFile(file, "utf8")).not.toContain(ERASURE_CANARY);
    expect(JSON.stringify(await current.listOperations())).not.toContain(ERASURE_CANARY);
    expect(JSON.stringify(await current.exportSnapshot())).not.toContain(ERASURE_CANARY);
  });
});

// A SqliteMemoryStore restore skips the write gate only for a held record the bundle carries identical in every persisted
// field. A held record the gate refuses today (written under writeGate: false) that a restore moves to another workspace,
// or gives another owner, tags or metadata, is an edit and is refused with MEMORY_WRITE_BLOCKED; unchanged, it restores.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memorySnapshotBundleFingerprint, type MemoryRecord, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

const HELD = { scope: "workspace", workspaceId: "ws-a", agentId: "assistant", kind: "semantic", importance: 0.5, tags: [] as string[], content: "Ana deploys with " + "AKIA" + "ABCDEFGHIJKLMNOP" } as const;
const EDITS: ReadonlyArray<readonly [string, (record: MemoryRecord) => MemoryRecord]> = [
  ["moves it to another workspace", (record) => ({ ...record, workspaceId: "ws-b" })],
  ["gives it another owner", (record) => ({ ...record, ownerId: "bo" })],
  ["gives it other tags", (record) => ({ ...record, tags: ["shared-with-cy"] })],
  ["gives it other metadata", (record) => ({ ...record, metadata: { ...(record.metadata ?? {}), note: "from Dee" } })]
];

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

/** A SQLite file holding HELD written under writeGate: false, reopened with the default gate. */
async function gatedStore(): Promise<{ readonly store: SqliteMemoryStore; readonly held: MemoryRecord }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-gate-identical-sqlite-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.sqlite");
  const open = await SqliteMemoryStore.open(file, { writeGate: false });
  const held = await open.put({ ...HELD, tags: [] });
  open.close?.();
  return { store: await SqliteMemoryStore.open(file), held };
}

function edited(bundle: MemorySnapshotBundle, id: string, edit: (record: MemoryRecord) => MemoryRecord): MemorySnapshotBundle {
  const records = bundle.records.map((record) => (record.id === id ? edit(record) : record));
  return { ...bundle, records, fingerprint: memorySnapshotBundleFingerprint({ ...bundle, records }) };
}

describe("SqliteMemoryStore restore skips the gate only for a held record identical in every field", () => {
  for (const [what, edit] of EDITS) {
    it(`a restore that ${what} is refused with MEMORY_WRITE_BLOCKED`, async () => {
      const { store, held } = await gatedStore();
      try {
        const bundle = await store.exportSnapshot({ includeOperations: true });
        await expect(store.restoreSnapshot(edited(bundle, held.id, edit))).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
        expect((await store.list()).find((record) => record.id === held.id)).toEqual(held);
      } finally {
        store.close?.();
      }
    });
  }

  it("the unchanged held record still restores", async () => {
    const { store, held } = await gatedStore();
    try {
      await expect(store.restoreSnapshot(await store.exportSnapshot({ includeOperations: true }))).resolves.toBeDefined();
      expect((await store.list()).map((record) => record.id)).toContain(held.id);
    } finally {
      store.close?.();
    }
  });
});

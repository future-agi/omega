import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list r3 review: the restore decides which listed ids its bundle names. It reads the bundle's parsed strings, as the file store does,
// so an id with a quote, a backslash or a control character is found, and it asks once per restore. The names are synthetic.

const CANARY = "ERASURE_CANARY_R3_REVIEW";

async function scratch<T>(run: (a: string, b: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erased-review-"));
  try {
    return await run(join(dir, "a"), join(dir, "b"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A bundle that holds no live record but whose log entries and link carry `CANARY` under `id`. */
async function bundleNaming(dir: string, id: string): Promise<MemorySnapshotBundle> {
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
  const gone = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: `Ana keeps ${CANARY}`, tags: [], importance: 0.5 });
  const kept = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
  await store.createLink({ sourceId: kept.id, targetId: gone.id, kind: "supports", label: `${CANARY}-label` });
  const bundle: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot()).split(gone.id).join(JSON.stringify(id).slice(1, -1)));
  store.close();
  return { ...bundle, records: bundle.records.filter((record) => record.id !== id) };
}

describe("a restore finds the erased ids its bundle names (erased-list r3 review)", () => {
  for (const id of ['mem_quote"d', "mem_back\\slash", "mem_line\nbreak", "mem_plain"]) {
    it(`scrubs the log entries and the link of the id ${JSON.stringify(id)}`, { timeout: 60_000 }, async () => {
      await scratch(async (aDir, bDir) => {
        const bundle = await bundleNaming(aDir, id);
        expect(bundle.operations?.map((operation) => operation.memoryId)).toContain(id); // the bundle names the id
        const target = await SqliteMemoryStore.open(join(bDir, "mem.db"));
        await target.recordErasedIds([id]);
        await target.restoreSnapshot(bundle, { allowFingerprintMismatch: true, replaceOperations: true });
        expect(JSON.stringify(await target.listOperations())).not.toContain(CANARY);
        expect(JSON.stringify(await target.listLinks())).not.toContain(CANARY);
        target.close();
      });
    });
  }

  it("asks which listed ids the bundle names once per restore, not once for the links and once for the log", { timeout: 60_000 }, async () => {
    await scratch(async (aDir, bDir) => {
      const bundle = await bundleNaming(aDir, "mem_named-once");
      const target = await SqliteMemoryStore.open(join(bDir, "mem.db"));
      await target.recordErasedIds(["mem_named-once"]);
      let asked = 0;
      const inner = target as unknown as { erasedIdsWithoutRecord(bundle: MemorySnapshotBundle): string[] };
      const original = inner.erasedIdsWithoutRecord.bind(target);
      inner.erasedIdsWithoutRecord = (named) => { asked += 1; return original(named); };
      await target.restoreSnapshot(bundle, { allowFingerprintMismatch: true, replaceOperations: true });
      expect(asked).toBe(1); // one walk over the bundle: the restore holds the write lock
      target.close();
    });
  });
});

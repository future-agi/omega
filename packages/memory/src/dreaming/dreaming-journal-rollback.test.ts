import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MEMORY_RETENTION_CLASS_METADATA_KEY, recordOperationalLesson } from "../index.js";
import { FileMemoryStore, type FileMemoryStoreOptions } from "../stores/memory.js";
import { DreamingEngine, InMemoryDreamReceiptStore } from "./engine.js";

// A dream and its rollback over a FileMemoryStore that keeps the opt-in journal (stores/memory-file-journal.ts): the dream keeps the
// document's bytes for a rollback only while the journal is empty, the whole-store rollback empties the journal, and the byte rollback
// of a store without the whole-store path is skipped when a journaled write landed after its restore.

const tempDirs: string[] = [];
const key = randomBytes(32);
const DAY_MS = 24 * 60 * 60 * 1000;
const WORKSPACE = "ws-journal-rb";

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function storeFileIn(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-dream-journal-"));
  tempDirs.push(dir);
  return path.join(dir, "memory.json");
}

const open = (file: string, options: FileMemoryStoreOptions = {}) =>
  new FileMemoryStore(file, { encryption: { key }, ...options });
const journalSize = (file: string) =>
  stat(`${file}.journal`).then(
    (stats) => stats.size,
    () => 0,
  );
const idsIn = async (file: string) =>
  new Set((await open(file).list(undefined, { allTenants: true })).map((saved) => saved.id));
const times = (baseMs: number) => ({
  dream: () => new Date(baseMs + 60 * DAY_MS).toISOString(),
  rollback: () => new Date(baseMs + 60 * DAY_MS + 60_000).toISOString(),
});

/** A record the dream purges (an expired lesson), one it decays, and two it consolidates: the dream rewrites the document. */
async function seedPurgeableStore(store: FileMemoryStore, baseMs: number): Promise<string[]> {
  const kept = await store.put({
    scope: "workspace",
    workspaceId: WORKSPACE,
    kind: "episodic",
    content: "Always run strict typecheck before publishing workspace packages",
    tags: ["engineering", "ci"],
    importance: 0.75,
    sessionId: "sess-1",
  });
  const second = await store.put({
    scope: "workspace",
    workspaceId: WORKSPACE,
    kind: "episodic",
    content: "Always run strict typecheck and unit tests before publishing packages",
    tags: ["engineering", "ci"],
    importance: 0.8,
    sessionId: "sess-2",
  });
  const expired = await recordOperationalLesson(
    store,
    {
      agentId: "agent-journal-rb",
      workspaceId: WORKSPACE,
      content: "AVOID: stale operational lesson purged by dream cycle",
      tags: ["ops-expired"],
      importance: 0.4,
    },
    { now: () => baseMs, ttlMs: 10 * DAY_MS },
  );
  const decayed = await store.put({
    scope: "workspace",
    workspaceId: WORKSPACE,
    kind: "procedural",
    content: "Decayed low-value temporary debug log",
    tags: ["tmp-debug"],
    importance: 0.2,
    metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" },
  });
  return [kept.id, second.id, expired.record.id, decayed.id];
}

/** Three similar records and nothing to purge: the dream adds what it consolidates, and its last write is a journal line. */
async function seedConsolidatingStore(store: FileMemoryStore): Promise<string[]> {
  const ids: string[] = [];
  for (const [n, content] of [
    "Always run strict typecheck before publishing workspace packages",
    "Always run strict typecheck and unit tests before publishing packages",
    "Always run the strict typecheck before publishing the packages",
  ].entries()) {
    const saved = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      kind: "episodic",
      content,
      tags: ["engineering", "ci"],
      importance: 0.75,
      sessionId: `sess-${n}`,
    });
    ids.push(saved.id);
  }
  return ids;
}

describe("a dream over a store that keeps the journal", () => {
  it("keeps no document bytes for its rollback while the journal holds lines, and the rollback keeps the journaled records", async () => {
    const file = await storeFileIn();
    const store = open(file, { journal: true });
    const baseMs = Date.now();
    const seeded = await seedPurgeableStore(store, baseMs);
    // Every write after the first was a journal line: the document alone does not hold the store.
    expect(await journalSize(file)).toBeGreaterThan(0);

    const receiptStore = new InMemoryDreamReceiptStore();
    const engine = new DreamingEngine({ store, receiptStore, storeFilePath: file });
    const receipt = await engine.runDreamCycle({
      now: times(baseMs).dream,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.status).toBe("applied");
    expect((await receiptStore.get(receipt.dreamId))?.undo?.priorFileBytesBase64).toBeUndefined();

    const result = await engine.rollbackDreamCycle(receipt.dreamId, {
      now: times(baseMs).rollback,
    });
    expect(result.restored).toBe(true);

    const ids = await idsIn(file);
    for (const id of seeded) expect(ids.has(id)).toBe(true); // three of them were only ever in the journal before the dream
    for (const id of receipt.undo?.addedRecordIds ?? []) expect(ids.has(id)).toBe(false);
    expect(await journalSize(file)).toBe(0);
  });

  it("the whole-store rollback empties the journal; lines a crash left before that truncate are not replayed, and are moved aside", async () => {
    const file = await storeFileIn();
    const seeded = await seedConsolidatingStore(open(file)); // written without the journal: the dream keeps the document's bytes
    expect(await journalSize(file)).toBe(0);

    const store = open(file, { journal: true });
    const receiptStore = new InMemoryDreamReceiptStore();
    const engine = new DreamingEngine({ store, receiptStore, storeFilePath: file });
    const baseMs = Date.now();
    const receipt = await engine.runDreamCycle({
      now: times(baseMs).dream,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.status).toBe("applied");
    expect(receipt.undo?.addedRecordIds?.length ?? 0).toBeGreaterThan(0);
    expect((await receiptStore.get(receipt.dreamId))?.undo?.priorFileBytesBase64).toBeDefined();
    const left = await readFile(`${file}.journal`);
    expect(left.length).toBeGreaterThan(0); // the dream's last write was a journal line

    const result = await engine.rollbackDreamCycle(receipt.dreamId, {
      now: times(baseMs).rollback,
    });
    expect(result.restored).toBe(true);
    expect(result.byteExact).toBe(true);
    expect(await journalSize(file)).toBe(0);
    const restored = await idsIn(file);
    expect([...restored].sort()).toEqual([...seeded].sort());

    // A crash between the rollback's rename and its truncate leaves the dream's lines beside the restored document. That document
    // does not list them as taken in, and they are on another version of it: they are never replayed, and are reported.
    await writeFile(`${file}.journal`, left, { mode: 0o600 });
    const reader = open(file);
    expect([...(await idsIn(file))].sort()).toEqual([...seeded].sort());
    await reader.list();
    expect(reader.loadReport()?.staleJournals?.map((name) => path.basename(name))).toEqual([
      "memory.json.journal",
    ]);

    // The next write moves them aside, never deletes them, and the store is as the rollback left it.
    const after = await reader.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Written after the crash",
      tags: ["after"],
      importance: 0.5,
    });
    const names = await readdir(path.dirname(file));
    expect(names.filter((name) => name.startsWith("memory.json.journal.stale-"))).toHaveLength(1);
    expect([...(await idsIn(file))].sort()).toEqual([...seeded, after.id].sort());
  });

  it("the byte rollback of a store without the whole-store path is skipped when a journaled write landed after its restore", async () => {
    const file = await storeFileIn();
    const seeded = await seedConsolidatingStore(open(file)); // written without the journal: the dream keeps the document's bytes
    const inner = open(file, { journal: true });
    const other = open(file, { journal: true });
    const wholeStore = Symbol.for("omega.memory.wholeStoreDreamRollback");
    let injected: string | undefined,
      armed = false,
      journalAfterInjection = 0;
    // The same store with no whole-store rollback (as a wrapper exposes it): the engine restores the snapshot, then writes the bytes
    // it kept. Another store's journaled write lands between the two; it changes the store but not the document's bytes.
    // An empty target: the store's own properties are non-configurable, and a proxy over it could not hide one.
    const store = new Proxy(Object.create(null) as FileMemoryStore, {
      getPrototypeOf: () => Object.getPrototypeOf(inner) as object,
      has: (_, name) => name !== wholeStore && Reflect.has(inner, name),
      getOwnPropertyDescriptor(_, name) {
        const own = name === wholeStore ? undefined : Reflect.getOwnPropertyDescriptor(inner, name);
        return own === undefined ? undefined : { ...own, configurable: true };
      },
      get(_, name) {
        const target = inner;
        if (name === wholeStore) return undefined;
        if (name === "restoreSnapshot")
          return async (...args: Parameters<FileMemoryStore["restoreSnapshot"]>) => {
            const restored = await target.restoreSnapshot(...args);
            if (armed) {
              injected = (
                await other.put({
                  scope: "workspace",
                  workspaceId: WORKSPACE,
                  content: "Written between the restore and the byte rollback",
                  tags: ["between"],
                  importance: 0.6,
                })
              ).id;
              journalAfterInjection = await journalSize(file);
            }
            return restored;
          };
        const value: unknown = Reflect.get(target, name, target);
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    const receiptStore = new InMemoryDreamReceiptStore();
    const engine = new DreamingEngine({ store, receiptStore, storeFilePath: file });
    const baseMs = Date.now();
    const receipt = await engine.runDreamCycle({
      now: times(baseMs).dream,
      decayConfig: { maxUnusedDays: 14 },
    });
    expect(receipt.status).toBe("applied");
    expect((await receiptStore.get(receipt.dreamId))?.undo?.priorFileBytesBase64).toBeDefined();

    armed = true;
    const result = await engine.rollbackDreamCycle(receipt.dreamId, {
      now: times(baseMs).rollback,
    });
    expect(result.restored).toBe(true);
    expect(injected).toBeDefined();
    expect(journalAfterInjection).toBeGreaterThan(0); // the write between them was a journal line, not a rewrite

    const ids = await idsIn(file);
    expect(ids.has(injected!)).toBe(true);
    for (const id of seeded) expect(ids.has(id)).toBe(true);
    for (const id of receipt.undo?.addedRecordIds ?? []) expect(ids.has(id)).toBe(false);
  });
});

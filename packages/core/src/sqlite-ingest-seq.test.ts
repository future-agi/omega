import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordIngestSeq } from "@omega/memory/rank";
import { SqliteMemoryStore } from "./sqlite.js";
import { createLocalUnifiedMind } from "./unified-mind.js";

const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-seq-"));
  dirs.push(dir);
  return dir;
}

describe("SqliteMemoryStore opt-in ingestSeq and ingestSeqTieBreak", () => {
  it("stamps monotonic metadata.ingestSeq across writes, reopens, sibling connections and snapshot restores", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
    const dbPath = path.join(await tempDir(), "mem.db");

    const store1 = await SqliteMemoryStore.open(dbPath, { ingestSeq: true });
    closers.push(() => store1.close());
    const r1 = await store1.put({ scope: "user", ownerId: "u1", content: "The director of Vaelor Relay is Oren.", tags: [], importance: 0.5 });
    const r2 = await store1.put({ scope: "user", ownerId: "u1", content: "The director of Vaelor Relay is Brava.", tags: [], importance: 0.5 });
    expect([recordIngestSeq(r1), recordIngestSeq(r2)]).toEqual([1, 2]);

    // A second connection writing to the same DB advances the sequence monotonically.
    const store2 = await SqliteMemoryStore.open(dbPath, { ingestSeq: true });
    closers.push(() => store2.close());
    const r3 = await store2.put({ scope: "user", ownerId: "u1", content: "The director of Vaelor Relay is Seln.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(r3)).toBe(3);

    // store1 observes the external write and assigns 4 next.
    const r4 = await store1.put({ scope: "user", ownerId: "u1", content: "The director of Vaelor Relay is Kova.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(r4)).toBe(4);

    // ingestSeqTieBreak orders tied same-day records newest-first.
    const hits = await store1.search({
      text: "Who is the director of Vaelor Relay?",
      scopes: ["user"],
      ownerId: "u1",
      limit: 4,
      retrieval: { mode: "keyword", ingestSeqTieBreak: true }
    });
    expect(hits.map((h) => h.record.id)).toEqual([r4.id, r3.id, r2.id, r1.id]);

    // Snapshot restore preserves monotonicity for subsequent writes.
    const bundle = await store1.exportSnapshot();
    const fresh = await SqliteMemoryStore.open(path.join(await tempDir(), "restored.db"), { ingestSeq: true });
    closers.push(() => fresh.close());
    await fresh.restoreSnapshot(bundle, { allowFingerprintMismatch: true });
    const r5 = await fresh.put({ scope: "user", ownerId: "u1", content: "The director of Vaelor Relay is Vela.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(r5)).toBe(5);
  });

  it("stays off on omitted, inherited, or getter ingestSeq without invoking accessors", async () => {
    const dbPath = path.join(await tempDir(), "off.db");
    const getter = vi.fn(() => { throw new Error("ingestSeq getter ran"); });
    const accOpts = Object.defineProperty({}, "ingestSeq", { enumerable: true, get: getter });
    const sAcc = await SqliteMemoryStore.open(dbPath, accOpts);
    closers.push(() => sAcc.close());
    const rAcc = await sAcc.put({ scope: "user", ownerId: "u1", content: "Alpha.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(rAcc)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();

    const inhOpts = Object.create({ ingestSeq: true });
    const sInh = await SqliteMemoryStore.open(":memory:", inhOpts);
    closers.push(() => sInh.close());
    const rInh = await sInh.put({ scope: "user", ownerId: "u1", content: "Beta.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(rInh)).toBeUndefined();
  });

  it("createLocalUnifiedMind forwards own data ingestSeq: true and ignores accessors/inherited values", async () => {
    const dirOn = await tempDir();
    const mindOn = createLocalUnifiedMind(dirOn, {
      stampProvenance: false,
      memoryEmbedding: { embedder: null, ingestSeq: true }
    });
    const saved = await mindOn.memory.put({ scope: "global", content: "Unified fact.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(saved)).toBe(1);

    const dirAcc = await tempDir();
    const getter = vi.fn(() => { throw new Error("unified-mind ingestSeq getter ran"); });
    const embAcc = Object.defineProperty({ embedder: null }, "ingestSeq", { enumerable: true, get: getter });
    const mindAcc = createLocalUnifiedMind(dirAcc, { stampProvenance: false, memoryEmbedding: embAcc as never });
    const savedAcc = await mindAcc.memory.put({ scope: "global", content: "No seq.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(savedAcc)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });
});

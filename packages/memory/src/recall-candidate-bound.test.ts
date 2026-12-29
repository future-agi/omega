import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { MemoryRecallPoolIndex } from "./stores/recall-pool.js";
import { SqliteVectorMemoryStore } from "./backends/memory-sqlite-vector.js";
import { TrajectDbMemoryStore } from "./backends/memory-trajectdb.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";

/**
 * InMemoryMemoryStore, FileMemoryStore, SqliteVectorMemoryStore and TrajectDbMemoryStore score a bounded candidate pool once a query
 * admits more than `recallCandidateLimit` records (default 2000, `null` off): the records sharing a query token (inverted
 * index), the most recent and the most important, each at most `limit` long. At most 4 x limit + 1 records are scored.
 */
const NOW = "2026-09-01T00:00:00.000Z";
const ROWS = 50_000;
const CAP = 2_000;
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function base(index: number, content: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { scope: "global", kind: "semantic", content, tags: [], importance: 0.5, metadata: { n: index } } as never;
}
const filler = (index: number) => `routine note ${index} about filler topic ${index % 97}`;
const request = (text: string, limit = 5): MemoryQuery => ({ text, scopes: ["global"], now: NOW, limit });

type Pooled = { search(q: MemoryQuery): Promise<{ record: MemoryRecord; score: number }[]>; put(r: ReturnType<typeof base>): Promise<MemoryRecord>; delete(id: string): Promise<boolean>; lastRecallPool(): { admitted: number; scored: number } | undefined };

async function memoryStore(options: Record<string, unknown> = {}): Promise<Pooled> {
  return new InMemoryMemoryStore({ selector: null, ...options }) as unknown as Pooled;
}
async function fileStore(options: Record<string, unknown> = {}): Promise<Pooled> {
  const dir = await mkdtemp(join(tmpdir(), "recall-pool-"));
  dirs.push(dir);
  // The 50k test below writes the document as plain JSON, so these stores are not sealed; sealing is not what this file measures.
  return new FileMemoryStore(join(dir, "memory.json"), { selector: null, encryption: false, ...options }) as unknown as Pooled;
}
async function sqliteStore(options: Record<string, unknown> = {}): Promise<Pooled> {
  return (await SqliteVectorMemoryStore.open(":memory:", { selector: null, ...options })) as unknown as Pooled;
}
async function trajectDbStore(options: Record<string, unknown> = {}): Promise<Pooled> {
  const dir = await mkdtemp(join(tmpdir(), "recall-pool-"));
  dirs.push(dir);
  return (await TrajectDbMemoryStore.open(join(dir, "memory.tedge"), { selector: null, ...options })) as unknown as Pooled;
}
const STORES: [string, (options?: Record<string, unknown>) => Promise<Pooled>][] = [["InMemoryMemoryStore", memoryStore], ["FileMemoryStore", fileStore], ["SqliteVectorMemoryStore", sqliteStore], ["TrajectDbMemoryStore", trajectDbStore]];

async function fill(store: Pooled, rows: number, special: [string, string][] = []): Promise<void> {
  for (let index = 0; index < rows; index += 1) await store.put(base(index, filler(index)));
  for (const [index, [, content]] of special.entries()) await store.put(base(rows + index, content));
}

describe.each(STORES)("recall candidate bound: %s", (_name, open) => {
  it("scores at most 4 x limit + 1 records of a search that admits more, and still finds the matching record", async () => {
    const store = await open({ recallCandidateLimit: 50 });
    await fill(store, 300, [["needle", "the zebra migration schedule is Tuesday"]]);
    const hits = await store.search(request("zebra migration"));
    expect(hits[0]?.record.content).toContain("zebra");
    const pool = store.lastRecallPool()!;
    expect(pool.admitted).toBe(301);
    expect(pool.scored).toBeLessThanOrEqual(4 * 50 + 1);
    expect(pool.scored).toBeGreaterThan(0);
  }, 120_000);

  it("ranks exactly as the unbounded path when the query admits no more than the limit", async () => {
    const bounded = await open({ recallCandidateLimit: 400 }), unbounded = await open({ recallCandidateLimit: null });
    for (const store of [bounded, unbounded]) await fill(store, 300, [["x", "quokka rendezvous plan"]]);
    for (const text of ["filler topic 5", "quokka rendezvous", "routine note 17", "nothing matches this"]) {
      const left = (await bounded.search(request(text, 25))).map((hit) => [hit.record.content, hit.score]);
      const right = (await unbounded.search(request(text, 25))).map((hit) => [hit.record.content, hit.score]);
      expect(left).toEqual(right);
    }
  }, 120_000);

  it("keeps the pool exact under update and delete: an erased record never comes back", async () => {
    const store = await open({ recallCandidateLimit: 50 });
    await fill(store, 200);
    const gone = await store.put(base(1, "ocelot expedition manifest"));
    const kept = await store.put(base(2, "ocelot expedition roster"));
    expect((await store.search(request("ocelot expedition"))).map((hit) => hit.record.id)).toContain(gone.id);
    expect(await store.delete(gone.id)).toBe(true);
    const after = await store.search(request("ocelot expedition"));
    expect(after.map((hit) => hit.record.id)).not.toContain(gone.id);
    expect(after[0]?.record.id).toBe(kept.id);
  }, 120_000);

  it("honors recallCandidateLimit: null as off (every admitted record is scored)", async () => {
    const store = await open({ recallCandidateLimit: null });
    await fill(store, 120);
    await store.search(request("filler topic 3"));
    expect(store.lastRecallPool()).toEqual({ admitted: 120, scored: 120 });
  }, 120_000);
});

describe("recall candidate bound: 50k records", () => {
  it(`InMemoryMemoryStore searches ${ROWS} records within a generous bound and scores at most 4 x ${CAP} + 1`, async () => {
    const store = await memoryStore();
    await fill(store, ROWS, [["needle", "the zebra migration schedule is Tuesday"]]);
    const started = performance.now();
    const hits = await store.search(request("zebra migration"));
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(hits[0]?.record.content).toContain("zebra");
    expect(store.lastRecallPool()!.scored).toBeLessThanOrEqual(4 * CAP + 1);
  }, 300_000);

  it(`FileMemoryStore searches ${ROWS} records within a generous bound and scores at most 4 x ${CAP} + 1`, async () => {
    const seed = await fileStore();
    await seed.put(base(0, "seed"));
    const dir = dirs[dirs.length - 1]!, path = join(dir, "memory.json");
    const document = JSON.parse(await readFile(path, "utf8")) as { records: MemoryRecord[] };
    const template = document.records[0]!;
    document.records = Array.from({ length: ROWS + 1 }, (_, index) => ({
      ...template, id: `row-${index}`, createdAt: NOW, updatedAt: NOW,
      content: index === ROWS ? "the zebra migration schedule is Tuesday" : filler(index)
    }));
    await writeFile(path, JSON.stringify(document));
    const store = new FileMemoryStore(path, { selector: null, encryption: false }) as unknown as Pooled;
    const started = performance.now();
    const hits = await store.search(request("zebra migration"));
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(hits[0]?.record.content).toContain("zebra");
    expect(store.lastRecallPool()!.scored).toBeLessThanOrEqual(4 * CAP + 1);
  }, 300_000);

  it(`SqliteVectorMemoryStore searches ${ROWS} records within a generous bound and scores at most 4 x ${CAP} + 1`, async () => {
    const store = await sqliteStore();
    const db = (store as unknown as { db: { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): unknown } } }).db;
    const insert = db.prepare("INSERT INTO omega_memory_records (id, seq, document) VALUES (?, ?, ?)");
    db.exec("BEGIN");
    for (let index = 0; index <= ROWS; index += 1) {
      const record = { ...base(index, index === ROWS ? "the zebra migration schedule is Tuesday" : filler(index)), id: `row-${index}`, createdAt: NOW, updatedAt: NOW };
      insert.run(record.id, index + 1, JSON.stringify(record));
    }
    db.exec("COMMIT");
    const started = performance.now();
    const hits = await store.search(request("zebra migration"));
    expect(performance.now() - started).toBeLessThan(30_000);
    expect(hits[0]?.record.content).toContain("zebra");
    expect(store.lastRecallPool()!.scored).toBeLessThanOrEqual(4 * CAP + 1);
  }, 300_000);
});

describe("recall candidate bound: the pool uses the keyword leg's stems", () => {
  it("above the limit, a record matching only by stem is in the pool", () => {
    const record = (id: string, content: string, updatedAt: string, importance: number): MemoryRecord =>
      ({ id, scope: "global", kind: "semantic", content, tags: [], importance, createdAt: updatedAt, updatedAt, metadata: {} }) as never;
    const limit = 5;
    // The target shares no surface token with the query ("seats" vs "seat"), is the oldest and the least important, so only the
    // inverted index over stems can bring it into the pool.
    const target = record("target", "the seats were reassigned", "2026-01-01T00:00:00.000Z", 0.01);
    const others = Array.from({ length: 40 }, (_, index) => record(`other-${index}`, `routine note ${index}`, `2026-06-${String(index % 28 + 1).padStart(2, "0")}T00:00:00.000Z`, 0.9));
    const all = [target, ...others];
    const held = new Map(all.map((entry) => [entry.id, entry]));
    const pool = new MemoryRecallPoolIndex().pool(all, "seat", limit, held);
    expect(pool).toBeDefined();
    expect(pool!.length).toBeLessThanOrEqual(3 * limit);
    expect(pool!.map((entry) => entry.id)).toContain("target");
  });
});

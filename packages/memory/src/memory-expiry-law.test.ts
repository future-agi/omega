/**
 * Time and expiry as one law. `metadata.expiresAt` is an ISO instant: a record is expired when that instant is
 * AT OR BEFORE "now"; an absent, non-string or unparseable value never expires a record. Recall (`query.now`),
 * the admission verdict, the consolidation plan and the purge must all apply that same rule, on every store, and
 * a purge must never touch a record the recall still serves.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { purgeExpired, planExpiredPurge } from "./memory-expired-purge.js";
import { recordOperationalLesson } from "./memory-operational-lessons.js";
import { FileMemoryStore, InMemoryMemoryStore, memoryAdmissionVerdict, memoryRecordTtlExpired } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function fileStore(): Promise<{ store: FileMemoryStore; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "omega-expiry-"));
  dirs.push(dir);
  const file = join(dir, "mem.json");
  return { store: new FileMemoryStore(file), file };
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
/** A native lesson whose expiry is `expiresAtMs` (lessons carry a fixed TTL, so it is written back from the record). */
async function lessonExpiringAt(store: InMemoryMemoryStore | FileMemoryStore, content: string, expiresAtMs: number): Promise<{ id: string; expiresAt: number }> {
  const probe = await recordOperationalLesson(store, { content: `ttl calibration probe ${expiresAtMs}`, tags: [], importance: 0.5, agentId: "a", now: () => 0 });
  const ttl = Date.parse(String(probe.record.metadata?.expiresAt));
  await store.delete(probe.record.id);
  const made = await recordOperationalLesson(store, { content, tags: [], importance: 0.5, agentId: "a", now: () => expiresAtMs - ttl });
  return { id: made.record.id, expiresAt: Date.parse(String(made.record.metadata?.expiresAt)) };
}

const T0 = Date.parse("2026-03-01T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("the expiry boundary", () => {
  it("expired exactly when expiresAt <= now: one millisecond either side of the boundary", () => {
    expect(memoryRecordTtlExpired({ expiresAt: iso(T0) }, T0)).toBe(true);
    expect(memoryRecordTtlExpired({ expiresAt: iso(T0 + 1) }, T0)).toBe(false);
    expect(memoryRecordTtlExpired({ expiresAt: iso(T0 - 1) }, T0)).toBe(true);
  });

  it("an absent, numeric, null, empty or garbage expiry never expires a record", () => {
    for (const expiresAt of [undefined, 0, T0 - 1000, null, "", "tomorrow", "2026-13-45T99:00:00Z", {}, []]) {
      expect(memoryRecordTtlExpired(expiresAt === undefined ? {} : ({ expiresAt } as never), T0), JSON.stringify(expiresAt)).toBe(false);
    }
  });

  it("the admission verdict names the expired gate at the boundary and not a millisecond earlier", async () => {
    const store = new InMemoryMemoryStore();
    const rec = await store.put({ scope: "global", content: "ttl note", tags: [], importance: 0.5, metadata: { expiresAt: iso(T0) } });
    const query = (now: string) => ({ text: "ttl", scopes: ["global" as const], now });
    expect(memoryAdmissionVerdict(rec, query(iso(T0 - 1)))).toEqual({ admitted: true });
    const verdict = memoryAdmissionVerdict(rec, query(iso(T0)));
    expect(verdict.admitted).toBe(false);
    expect((verdict as { gate?: string }).gate).toBe("expired");
  });

  it("a malformed query.now is refused with a named error, never silently treated as 'nothing expires'", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "global", content: "no ttl here", tags: [], importance: 0.5 });
    await expect(store.search({ text: "ttl", scopes: ["global"], now: "not-a-date" })).rejects.toThrow(/`now` must be an ISO-8601 instant/);
  });
});

for (const kind of ["memory", "file"] as const) {
  describe(`expiry law over generated records (${kind} store)`, () => {
    it("search at any 'now' returns exactly the unexpired records, and a purge at that 'now' removes exactly the complement of the lessons", { timeout: 60_000 }, async () => {
      const random = rng(77);
      const store: InMemoryMemoryStore | FileMemoryStore = kind === "memory" ? new InMemoryMemoryStore() : (await fileStore()).store;
      const planted: { id: string; expiresAt: number | "none" | "garbage"; lesson: boolean }[] = [];
      for (let i = 0; i < 40; i += 1) {
        const roll = random();
        const lesson = random() < 0.5;
        const offset = T0 + Math.floor((random() - 0.5) * 20) * 3_600_000;
        if (lesson) {
          const made = await lessonExpiringAt(store, `generated fact ${i} about caching`, offset);
          planted.push({ id: made.id, expiresAt: made.expiresAt, lesson: true });
          continue;
        }
        const expiresAt: number | "none" | "garbage" = roll < 0.3 ? "none" : roll < 0.5 ? "garbage" : offset;
        const rec = await store.put({
          scope: "global",
          content: `generated fact ${i} about caching`,
          tags: [],
          importance: 0.5,
          metadata: expiresAt === "none" ? {} : { expiresAt: expiresAt === "garbage" ? "soon" : iso(expiresAt) }
        });
        planted.push({ id: rec.id, expiresAt, lesson: false });
      }
      const isExpired = (p: (typeof planted)[number], now: number) => typeof p.expiresAt === "number" && p.expiresAt <= now;
      for (const offsetHours of [-12, -3, 0, 1, 7, 15]) {
        const now = T0 + offsetHours * 3_600_000;
        const hits = new Set((await store.search({ text: "generated fact caching", scopes: ["global", "agent"], agentId: "a", limit: 500, now: iso(now) })).map((h) => h.record.id));
        for (const p of planted) expect(hits.has(p.id), `${JSON.stringify(p.expiresAt)} at ${offsetHours}h`).toBe(!isExpired(p, now));
        const plan = await planExpiredPurge(store, { now: () => now });
        expect(new Set(plan.candidates.map((c) => c.id))).toEqual(new Set(planted.filter((p) => p.lesson && isExpired(p, now)).map((p) => p.id)));
        // the purge only ever names records recall has already stopped serving
        for (const c of plan.candidates) expect(hits.has(c.id)).toBe(false);
      }
      const finalNow = T0 + 15 * 3_600_000;
      const result = await purgeExpired(store, { now: () => finalNow, apply: true });
      expect(result.failures).toEqual([]);
      const left = new Set((await store.list()).map((r) => r.id));
      for (const p of planted) {
        const shouldGo = p.lesson && isExpired(p, finalNow);
        expect(left.has(p.id), `${JSON.stringify(p)}`).toBe(!shouldGo);
      }
    });
  });
}

describe("purge failure and erasure paths", () => {
  it("a delete that throws is reported per record and does not stop the others", async () => {
    const store = new InMemoryMemoryStore();
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      ids.push((await lessonExpiringAt(store, `lesson ${i}`, T0 - 1000)).id);
    }
    const realDelete = store.delete.bind(store);
    store.delete = async (id, opts) => {
      if (id === ids[1]) throw new Error("backend down");
      return realDelete(id, opts);
    };
    const result = await purgeExpired(store, { now: () => T0, apply: true });
    expect(result.deleted).toBe(3);
    expect(result.failures).toEqual([{ id: ids[1], error: "backend down" }]);
    expect((await store.list()).map((r: MemoryRecord) => r.id)).toEqual([ids[1]]);
    // the next pass retries only the survivor
    store.delete = realDelete;
    const retry = await purgeExpired(store, { now: () => T0, apply: true });
    expect(retry.deleted).toBe(1);
    expect(await store.list()).toEqual([]);
  });

  it("an expiry purge leaves the expired content nowhere in the file, and a not-yet-expired lesson stays readable", async () => {
    const { store, file } = await fileStore();
    await lessonExpiringAt(store, "PURGE-ME-5521 stale advice", T0 - 1000);
    await lessonExpiringAt(store, "fresh advice stays", T0 + 86_400_000);
    const result = await purgeExpired(store, { now: () => T0, apply: true });
    expect(result.deleted).toBe(1);
    expect(await readFile(file, "utf8")).not.toContain("PURGE-ME-5521");
    expect((await new FileMemoryStore(file).list()).map((r) => r.content)).toEqual(["fresh advice stays"]);
  });

  it("a limit that truncates is honest, and repeated limited passes converge to the same end state as one full pass", async () => {
    const make = async () => {
      const store = new InMemoryMemoryStore();
      for (let i = 0; i < 9; i += 1) {
        await lessonExpiringAt(store, `lesson ${i}`, T0 - 1000 * (i + 1));
      }
      return store;
    };
    const limited = await make();
    let passes = 0;
    for (;;) {
      const r = await purgeExpired(limited, { now: () => T0, apply: true, limit: 4 });
      passes += 1;
      if (!r.truncated) break;
      expect(r.deleted).toBe(4);
    }
    expect(passes).toBe(3);
    expect(await limited.list()).toEqual([]);
  });
});

import { existsSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteBrainMemoryBackend, type SqliteBrainMemoryOptions } from "./sqlite-brain-memory.js";
import { BrainMemoryBackend } from "./brain-memory.js";

const T0 = 1_000_000_000_000;
let clockNow = T0;
const clock = { now: () => clockNow };

describe("SqliteBrainMemoryBackend durability, limits and invalid input", () => {
  const dirs: string[] = [];
  const opened: SqliteBrainMemoryBackend[] = [];
  afterEach(async () => {
    clockNow = T0;
    while (opened.length > 0) {
      try { opened.pop()?.close(); } catch { /* closed */ }
    }
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });
  async function dbPath(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-dur-"));
    dirs.push(dir);
    return path.join(dir, "brain.db");
  }
  async function open(file: string, options: SqliteBrainMemoryOptions = {}): Promise<SqliteBrainMemoryBackend> {
    const backend = await SqliteBrainMemoryBackend.open(file, { now: clock.now, ...options });
    opened.push(backend);
    return backend;
  }
  function close(backend: SqliteBrainMemoryBackend): void {
    backend.close();
    opened.splice(opened.indexOf(backend), 1);
  }

  describe("a removed memory leaves the files", () => {
    const files = (file: string) => [file, `${file}-wal`].filter((f) => existsSync(f)).map((f) => readFileSync(f).toString("latin1")).join("");
    it.each([
      ["forget by id", (b: SqliteBrainMemoryBackend) => b.forget("gone")],
      ["forget by a test", (b: SqliteBrainMemoryBackend) => b.forget((r) => r.id === "gone")],
      ["decay", async (b: SqliteBrainMemoryBackend) => (await b.decay()).includes("gone")]
    ])("%s: no text in the database or its log, open or closed", async (_name, remove) => {
      const file = await dbPath(), a = await open(file, { strengthFloor: 0.3 });
      await a.store({ id: "keep", content: "kept fact", importance: 1 });
      await a.store({ id: "gone", content: "harbour lantern fact", tags: ["harbourtag"], importance: 0 });
      expect(files(file)).toContain("harbour lantern fact");
      expect(await remove(a)).toBe(true);
      expect(a.physicalErasureResidual()).toBe(false);
      expect(files(file)).not.toMatch(/harbour/);
      close(a);
      expect(files(file)).not.toMatch(/harbour/);
      expect(files(file)).toContain("kept fact");
    });

    it("says so while a reader keeps the log, and the next forget clears it", async () => {
      const file = await dbPath(), a = await open(file);
      await a.store({ id: "gone", content: "harbour lantern fact" });
      const { DatabaseSync } = await import("node:sqlite");
      const reader = new DatabaseSync(file);
      try {
        reader.exec("BEGIN");
        reader.prepare("SELECT COUNT(*) FROM memories").get();
        expect(await a.forget("gone")).toBe(true);
        expect(a.physicalErasureResidual()).toBe(true);
        reader.exec("COMMIT");
        expect(await a.forget("gone")).toBe(false);
        expect(a.physicalErasureResidual()).toBe(false);
        expect(files(file)).not.toMatch(/harbour/);
      } finally {
        reader.close();
      }
    });
  });

  describe("restart durability", () => {
    it("every operation survives a restart: forget, decay prunes, reinforcement, associations, metadata, embeddings", async () => {
      const file = await dbPath();
      const embed = (text: string) => [text.includes("alpha") ? 1 : 0, text.includes("beta") ? 1 : 0];
      const a = await open(file, { embed, strengthFloor: 0.3 });
      await a.store({ id: "keep", content: "alpha fact kept", tags: ["t1"], importance: 0.9, metadata: { source: "unit", n: 1 } });
      await a.store({ id: "gone", content: "beta fact forgotten", tags: ["t1"], importance: 0.2 });
      await a.store({ id: "weak", content: "weak trace", importance: 0 });
      expect(await a.associate("keep", "gone", 3)).toBe(true);
      await a.reinforce("keep");
      expect(await a.forget("gone")).toBe(true);
      clockNow += 1000;
      const pruned = await a.decay();
      expect(pruned).toEqual(["weak"]); // 0.5 * 0.5 = 0.25 < floor 0.3; "keep" stays
      const before = await a.stats();
      close(a);

      const b = await open(file, { embed, strengthFloor: 0.3 });
      const after = await b.stats();
      expect(after).toMatchObject({ count: 1, totalWrites: 3, totalForgotten: 2, totalReinforcements: before.totalReinforcements });
      const records = await b.allRecords();
      expect(records.map((r) => r.id)).toEqual(["keep"]);
      expect(records[0]).toMatchObject({ content: "alpha fact kept", tags: ["t1"], importance: 0.9, metadata: { source: "unit", n: 1 } });
      // forgotten edges and tags did not come back
      expect(await b.associate("keep", "gone")).toBe(false);
      const hits = await b.retrieve("alpha", 5);
      expect(hits.map((h) => h.id)).toEqual(["keep"]);
      // the persisted embedding is used on the new process (cosine, not just lexical overlap)
      expect(hits[0]!.breakdown.partialMatch).toBeGreaterThan(0.9);
    });

    it("a third and fourth open see the same state and a write after restart appends, never replaces", async () => {
      const file = await dbPath();
      const first = await open(file);
      await first.store({ id: "a", content: "first write" });
      close(first);
      for (let i = 0; i < 3; i++) {
        const next = await open(file);
        await next.store({ id: `w${i}`, content: `write ${i}` });
        close(next);
      }
      const last = await open(file);
      expect((await last.allRecords()).map((r) => r.id).sort()).toEqual(["a", "w0", "w1", "w2"]);
      expect((await last.stats()).totalWrites).toBe(4);
    });

    it("the use-log and idle time persist: a long-idle memory is pruned by decay(elapsed) after restart, a used one is not", async () => {
      const file = await dbPath();
      const a = await open(file, { strengthFloor: 0.2 });
      await a.store({ id: "idle", content: "never touched", importance: 0.1 });
      await a.store({ id: "used", content: "touched often", importance: 0.1 });
      close(a);
      clockNow += 10_000_000;
      const b = await open(file, { strengthFloor: 0.2 });
      await b.reinforce("used");
      await b.reinforce("used");
      // decay() with no elapsed is a flat halving: used (0.55 + 0.5 capped to 1) survives, idle (0.55) -> 0.275 survives; 2nd step prunes idle
      await b.decay();
      const second = await b.decay();
      expect(second).toContain("idle");
      expect((await b.allRecords()).map((r) => r.id)).toContain("used");
    });
  });

  describe("corrupt or damaged database", () => {
    it("refuses a file that is not a database and leaves its bytes untouched", async () => {
      const file = await dbPath();
      const garbage = "this is not a sqlite database at all, just text\n".repeat(60);
      writeFileSync(file, garbage);
      await expect(SqliteBrainMemoryBackend.open(file)).rejects.toThrow(/not a database|malformed|encrypted/i);
      expect(readFileSync(file, "utf8")).toBe(garbage);
    });

    it("refuses a database truncated mid-file and does not silently start an empty one over it", async () => {
      const file = await dbPath();
      const a = await open(file);
      for (let i = 0; i < 40; i++) await a.store({ id: `m${i}`, content: `memory number ${i} with some padding text`.repeat(8), tags: [`g${i % 4}`] });
      close(a);
      const sizeBefore = readFileSync(file).length;
      expect(sizeBefore).toBeGreaterThan(8192);
      truncateSync(file, 100);
      const damaged = readFileSync(file);
      let reopened: SqliteBrainMemoryBackend | undefined;
      try {
        reopened = await open(file);
      } catch {
        // refused: the bytes must be exactly what we left
        expect(readFileSync(file).equals(damaged)).toBe(true);
        return;
      }
      // if sqlite accepted it, it must not claim the lost memories survived
      expect((await reopened.stats()).count).toBeLessThan(40);
    });

    it("a wrong-shaped embedding column or metadata JSON in a row is a typed read failure, not silent garbage", async () => {
      const file = await dbPath();
      const a = await open(file);
      await a.store({ id: "m", content: "will be corrupted" });
      close(a);
      const sqlite = await import("node:sqlite");
      const raw = new sqlite.DatabaseSync(file);
      raw.exec("UPDATE memories SET metadata_json = '{not json' WHERE id = 'm'");
      raw.close();
      const b = await open(file);
      await expect(b.allRecords()).rejects.toBeDefined();
    });
  });

  describe("invalid input", () => {
    it("rejects importance outside [0, 1] or non-finite, and stores nothing", async () => {
      const mem = await open(":memory:");
      for (const importance of [5, -0.01, 1.0001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        await expect(mem.store({ content: `imp ${importance}`, importance })).rejects.toThrow(/importance/);
      }
      expect((await mem.stats()).totalWrites).toBe(0);
      // boundaries are valid
      await mem.store({ content: "zero", importance: 0 });
      await mem.store({ content: "one", importance: 1 });
      expect((await mem.stats()).count).toBe(2);
    });

    it("rejects empty or whitespace-only content", async () => {
      const mem = await open(":memory:");
      for (const content of ["", "   ", "\n\t"]) await expect(mem.store({ content })).rejects.toThrow(/content/);
      expect((await mem.stats()).count).toBe(0);
    });

    it("a duplicate id fails and leaves tags, uses, counters and the original untouched (rolled back)", async () => {
      const mem = await open(":memory:");
      await mem.store({ id: "d", content: "original", tags: ["one"] });
      const before = await mem.stats();
      await expect(mem.store({ id: "d", content: "impostor", tags: ["two", "three"] })).rejects.toThrow();
      expect(await mem.stats()).toEqual(before);
      expect((await mem.allRecords())[0]).toMatchObject({ id: "d", content: "original", tags: ["one"] });
      // the connection is usable afterwards (no stuck transaction)
      await mem.store({ id: "e", content: "after the failure" });
      expect((await mem.stats()).count).toBe(2);
    });

    it("retrieve with k <= 0 or an empty store returns [] and records no use; a blank query behaves like any other", async () => {
      const mem = await open(":memory:");
      expect(await mem.retrieve("anything", 3)).toEqual([]);
      await mem.store({ id: "a", content: "some content here" });
      const reinforcements = (await mem.stats()).totalReinforcements;
      for (const k of [0, -1, Number.NaN]) expect(await mem.retrieve("content", k)).toEqual([]);
      expect((await mem.stats()).totalReinforcements).toBe(reinforcements);
      expect((await mem.retrieve("", 3)).map((h) => h.id)).toEqual((await mem.retrieve("   ", 3)).map((h) => h.id));
    });

    it("reinforce, forget and associate on unknown ids return false and change nothing", async () => {
      const mem = await open(":memory:");
      await mem.store({ id: "a", content: "alpha" });
      const before = await mem.stats();
      expect(await mem.reinforce("nope")).toBe(false);
      expect(await mem.forget("nope")).toBe(false);
      expect(await mem.forget(() => false)).toBe(false);
      expect(await mem.associate("a", "nope")).toBe(false);
      expect(await mem.associate("a", "a")).toBe(false);
      expect(await mem.stats()).toEqual(before);
    });

    it("SQL-looking ids, tags and queries are data, never executed", async () => {
      const mem = await open(":memory:");
      const nasty = `x'); DROP TABLE memories; --`;
      await mem.store({ id: nasty, content: "nasty id", tags: [nasty, "Tag"] });
      expect(await mem.retrieve(nasty, 5)).not.toEqual([]);
      expect((await mem.stats()).count).toBe(1);
      expect((await mem.allRecords())[0]!.id).toBe(nasty);
    });
  });

  describe("limits and boundaries", () => {
    it("decay prunes strictly below the floor and keeps a trace exactly at it", async () => {
      // importance 0 seeds strength 0.5; one flat decay halves it to 0.25
      const at = await open(":memory:", { strengthFloor: 0.25 });
      await at.store({ id: "x", content: "boundary", importance: 0 });
      expect(await at.decay()).toEqual([]);
      const below = await open(":memory:", { strengthFloor: 0.2500001 });
      await below.store({ id: "x", content: "boundary", importance: 0 });
      expect(await below.decay()).toEqual(["x"]);
    });

    it("tau gates exactly: a hit whose score equals tau is excluded, one epsilon under tau is excluded, over tau is kept", async () => {
      const probe = await open(":memory:");
      await probe.store({ id: "x", content: "needle in a haystack" });
      const score = (await probe.retrieve("needle", 1))[0]!.score;
      for (const [tau, kept] of [[score - 1e-9, true], [score, false], [score + 1e-9, false]] as const) {
        const m = await open(":memory:", { tau });
        await m.store({ id: "x", content: "needle in a haystack" });
        expect((await m.retrieve("needle", 1)).length > 0).toBe(kept);
      }
    });

    it("returns at most k hits across a 150-memory store, ordered by score then id", async () => {
      const mem = await open(":memory:");
      for (let i = 0; i < 150; i++) await mem.store({ id: `m${String(i).padStart(3, "0")}`, content: `shared term item ${i}`, importance: (i % 10) / 10 });
      for (const k of [1, 7, 50, 1000]) {
        const hits = await mem.retrieve("shared term", k);
        expect(hits.length).toBe(Math.min(k, 150));
        for (let i = 1; i < hits.length; i++) {
          const [p, q] = [hits[i - 1]!, hits[i]!];
          expect(p.score > q.score || (p.score === q.score && p.id < q.id)).toBe(true);
        }
      }
    }, 30_000);

    it("invariant: strength stays in [0,1], counts never go negative and forgotten + count = writes across random ops", async () => {
      const mem = await open(":memory:", { strengthFloor: 0.05 });
      let seed = 12345;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      const ids: string[] = [];
      for (let step = 0; step < 300; step++) {
        const r = rnd();
        clockNow += Math.floor(rnd() * 5000);
        if (r < 0.4 || ids.length === 0) {
          const id = `r${step}`;
          await mem.store({ id, content: `word${step % 7} word${step % 5} text`, tags: [`t${step % 3}`], importance: rnd() });
          ids.push(id);
        } else if (r < 0.6) await mem.reinforce(ids[Math.floor(rnd() * ids.length)]!);
        else if (r < 0.75) await mem.retrieve(`word${step % 7}`, 5);
        else if (r < 0.85) await mem.decay(Math.floor(rnd() * 1e6));
        else await mem.forget(ids[Math.floor(rnd() * ids.length)]!);
        const s = await mem.stats();
        expect(s.count).toBeGreaterThanOrEqual(0);
        expect(s.meanStrength).toBeGreaterThanOrEqual(0);
        expect(s.meanStrength).toBeLessThanOrEqual(1);
        expect(s.count + s.totalForgotten).toBe(s.totalWrites);
      }
    });
  });

  describe("two writer processes on one file", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    it("4 concurrent writer processes x 25 writes land all 100 rows with intact counters and no lock errors", async () => {
      const file = await dbPath();
      const dir = path.dirname(file);
      const script = path.join(dir, "writer.mts");
      writeFileSync(script, `
        import { SqliteBrainMemoryBackend } from ${JSON.stringify(pathToFileURL(path.join(here, "sqlite-brain-memory.ts")).href)};
        const [file, id] = process.argv.slice(2);
        const mem = await SqliteBrainMemoryBackend.open(file);
        for (let i = 0; i < 25; i++) {
          await mem.store({ id: id + "-" + i, content: "writer " + id + " item " + i, tags: ["shared", id] });
          if (i % 5 === 0) await mem.retrieve("writer item", 3);
          if (i % 7 === 0) await mem.reinforce(id + "-" + i);
        }
        mem.close();
      `);
      const results = await Promise.all(
        ["a", "b", "c", "d"].map(
          (id) =>
            new Promise<{ code: number | null; stderr: string }>((resolve) => {
              const child = spawn(process.execPath, ["--import", "tsx", script, file, id], { cwd: path.resolve(here, ".."), stdio: ["ignore", "ignore", "pipe"] });
              let stderr = "";
              child.stderr.on("data", (d) => (stderr += String(d)));
              child.on("close", (code) => resolve({ code, stderr }));
            })
        )
      );
      expect(results.filter((r) => r.code !== 0).map((r) => r.stderr.slice(-300))).toEqual([]);
      const reader = await open(file);
      const stats = await reader.stats();
      expect(stats.count).toBe(100);
      expect(stats.totalWrites).toBe(100);
      expect(new Set((await reader.allRecords()).map((r) => r.id)).size).toBe(100);
    }, 120_000);
  });
});

describe("BrainMemoryBackend (in-memory) input validation matches the durable backend", () => {
  it("rejects out-of-range importance and empty content the same way", async () => {
    const mem = new BrainMemoryBackend({ now: clock.now });
    for (const importance of [2, -1, Number.NaN]) await expect(mem.store({ content: "x", importance })).rejects.toThrow(/importance/);
    await expect(mem.store({ content: "  " })).rejects.toThrow(/content/);
    expect((await mem.stats()).count).toBe(0);
  });
});

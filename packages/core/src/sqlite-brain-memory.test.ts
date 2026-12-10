import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import {
  runWithColdInitRetry,
  SqliteBrainMemoryBackend,
  type SqliteBrainEmbed,
  type SqliteBrainMemoryOptions
} from "./sqlite-brain-memory.js";
import { OMEGA_MEMORY_BACKEND_PROTOCOL } from "@omega/memory/machinery";

/**
 * A controllable clock so ACT-R base-level (power-law over the use-log) is exact.
 * Starts at a fixed epoch; `advance(ms)` moves it forward.
 */
function makeClock(start = 1_000_000_000_000): { now: () => number; advance: (ms: number) => void; set: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    set: (ms: number) => {
      t = ms;
    }
  };
}

/**
 * Deterministic concept embedder so the cosine relevance path is exercised: a
 * paraphrase ("revert"/"undo") projects onto the same basis dimension as
 * "rollback" so cosine > 0 with zero literal token overlap.
 */
const CONCEPT_DIMENSIONS: ReadonlyArray<readonly string[]> = [
  ["rollback", "revert", "undo", "reverting"],
  ["deploy", "deployment", "release", "ship"],
  ["database", "db", "migration", "schema"]
];
const conceptEmbed: SqliteBrainEmbed = (text: string): number[] => {
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/g).filter(Boolean);
  const vector = new Array<number>(CONCEPT_DIMENSIONS.length).fill(0);
  for (const token of tokens) {
    for (let dim = 0; dim < CONCEPT_DIMENSIONS.length; dim += 1) {
      if (CONCEPT_DIMENSIONS[dim]!.includes(token)) {
        vector[dim] = (vector[dim] ?? 0) + 1;
      }
    }
  }
  return vector;
};

describe("SqliteBrainMemoryBackend", () => {
  const dirs: string[] = [];
  const opened: SqliteBrainMemoryBackend[] = [];

  const track = (b: SqliteBrainMemoryBackend): SqliteBrainMemoryBackend => {
    opened.push(b);
    return b;
  };

  async function openMemory(options: SqliteBrainMemoryOptions = {}): Promise<SqliteBrainMemoryBackend> {
    return track(await SqliteBrainMemoryBackend.open(":memory:", options));
  }

  async function tempDbPath(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-brain-"));
    dirs.push(dir);
    return path.join(dir, "brain.db");
  }

  afterEach(async () => {
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        /* already closed */
      }
    }
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("implements the OmegaMemoryBackend surface and reports protocol stats", async () => {
    const mem = await openMemory();
    expect(mem.backend).toBe("sqlite-brain");
    const rec = await mem.store({ content: "the deploy pipeline broke on friday", tags: ["deploy"] });
    expect(rec.id).toMatch(/^mem/);
    expect(rec.content).toBe("the deploy pipeline broke on friday");

    const stats = await mem.stats();
    expect(stats.protocol).toBe(OMEGA_MEMORY_BACKEND_PROTOCOL);
    expect(stats.backend).toBe("sqlite-brain");
    expect(stats.count).toBe(1);
    expect(stats.totalWrites).toBe(1);
    expect(stats.meanStrength).toBeGreaterThan(0);
  });

  it("retrieves scored, ranked, tau-gated hits each with a full breakdown", async () => {
    const clock = makeClock();
    const mem = await openMemory({ now: clock.now });
    await mem.store({ id: "a", content: "rollback the bad deploy", tags: ["rollback", "deploy"] });
    await mem.store({ id: "b", content: "the cake recipe needs flour", tags: ["recipe"] });

    const hits = await mem.retrieve("how do I rollback a deploy", 5);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    // The matching item ranks first and outranks the unrelated recipe.
    expect(hits[0]!.id).toBe("a");
    const a = hits.find((h) => h.id === "a")!;
    const b = hits.find((h) => h.id === "b");
    if (b !== undefined) {
      expect(a.score).toBeGreaterThan(b.score);
    }
    const top = hits[0]!;
    expect(top.score).toBeGreaterThan(0);
    // Every term in the breakdown is present and numeric.
    expect(typeof top.breakdown.baseLevel).toBe("number");
    expect(typeof top.breakdown.spreading).toBe("number");
    expect(typeof top.breakdown.partialMatch).toBe("number");
    expect(typeof top.breakdown.importance).toBe("number");
    expect(typeof top.breakdown.strength).toBe("number");
  });

  it("is threshold-gated and variable-count <= k (never a fixed top-k)", async () => {
    const clock = makeClock();
    // Isolate the relevance term: a zero-overlap item then scores exactly 0 and is
    // dropped at tau=0, while an overlapping one survives -> variable <= k.
    const mem = await openMemory({
      now: clock.now,
      weights: { wBase: 0, wSpread: 0, wRel: 1, wImp: 0 },
      tau: 0
    });
    await mem.store({ id: "match", content: "rollback the deploy" });
    await mem.store({ id: "unrelated", content: "a quiet walk in the park" });

    const hits = await mem.retrieve("rollback deploy", 5);
    // k=5 was asked but only the lexically-overlapping item clears tau.
    expect(hits.map((h) => h.id)).toEqual(["match"]);
    expect(hits.length).toBeLessThan(5);
  });

  it("ranks a frequently-used item above a one-off on an otherwise-equal query (base-level frequency)", async () => {
    const clock = makeClock();
    // Disable relevance/importance contributions to ISOLATE the base-level term so
    // the ONLY differentiator is the ACT-R recency*frequency over the use-log.
    const mem = await openMemory({
      now: clock.now,
      weights: { wBase: 1, wSpread: 0, wRel: 0, wImp: 0 },
      tau: -1 // both items are hits; we assert ORDER, not gating
    });
    await mem.store({ id: "frequent", content: "shared topic note", tags: ["topic"] });
    await mem.store({ id: "oneoff", content: "shared topic note", tags: ["topic"] });

    // Reinforce "frequent" several times (spaced) so it accrues many recent uses.
    for (let i = 0; i < 4; i += 1) {
      clock.advance(1000);
      await mem.reinforce("frequent");
    }
    clock.advance(1000);

    const hits = await mem.retrieve("topic", 5);
    const frequent = hits.find((h) => h.id === "frequent");
    const oneoff = hits.find((h) => h.id === "oneoff");
    expect(frequent).toBeDefined();
    expect(oneoff).toBeDefined();
    expect(frequent!.score).toBeGreaterThan(oneoff!.score);
    expect(hits[0]!.id).toBe("frequent");
  });

  it("surfaces an associatively-linked item via TAG spreading with NO lexical overlap", async () => {
    const clock = makeClock();
    const mem = await openMemory({ now: clock.now });
    // Two items that co-occur (shared single-token "incident42" tag) build a Hebbian
    // edge on store. NOTE: tags are matched verbatim against tokenized query terms,
    // so a hyphenated tag like "incident-42" would never seed — use a single token.
    await mem.store({ id: "symptom", content: "users saw 500 errors at checkout", tags: ["incident42"] });
    // Filler stores so symptom + cause fall OUTSIDE the COSTORE window -> the ONLY
    // link between them is the shared TAG (isolates tag-based spreading, not co-store).
    await mem.store({ id: "f1", content: "unrelated note one", tags: ["misc1"] });
    await mem.store({ id: "f2", content: "unrelated note two", tags: ["misc2"] });
    await mem.store({ id: "f3", content: "unrelated note three", tags: ["misc3"] });
    await mem.store({ id: "f4", content: "unrelated note four", tags: ["misc4"] });
    await mem.store({ id: "cause", content: "payment provider rotated its api credentials", tags: ["incident42"] });

    // Query carries the "incident42" tag (seeds both symptom + cause as sources) but
    // has ZERO lexical overlap with the cause's content. Spreading surfaces "cause".
    const hits = await mem.retrieve("incident42 checkout 500 errors", 5);
    const ids = hits.map((h) => h.id);
    expect(ids).toContain("cause");
    const causeHit = hits.find((h) => h.id === "cause")!;
    // The cause surfaced through the spreading term: its CONTENT shares no token
    // with the query, so spreading (not content relevance) is what reached it.
    expect(causeHit.breakdown.spreading!).toBeGreaterThan(0);
    // Spreading dominates the (tag-only) lexical overlap for this non-lexical hit.
    expect(causeHit.breakdown.spreading!).toBeGreaterThan(causeHit.breakdown.partialMatch!);
  });

  it("uses the injected embedder for semantic (paraphrase) relevance", async () => {
    const clock = makeClock();
    const mem = await openMemory({ now: clock.now, embed: conceptEmbed, weights: { wBase: 0, wSpread: 0, wRel: 1, wImp: 0 } });
    await mem.store({ id: "rb", content: "rollback the release" });
    await mem.store({ id: "noise", content: "the database migration ran" });

    // "undo" / "revert" share no literal token with "rollback" but project onto the
    // same concept dimension, so cosine relevance surfaces "rb".
    const hits = await mem.retrieve("how to undo a revert", 5);
    expect(hits[0]!.id).toBe("rb");
    expect(hits[0]!.breakdown.partialMatch!).toBeGreaterThan(0);
  });

  it("reinforce raises an item's rank (testing effect)", async () => {
    const clock = makeClock();
    const mem = await openMemory({ now: clock.now });
    await mem.store({ id: "x", content: "shared note about caching", tags: ["cache"] });
    await mem.store({ id: "y", content: "shared note about caching", tags: ["cache"] });

    const before = await mem.retrieve("caching note", 5);
    // Deterministic tiebreak puts "x" first when scores tie.
    expect(before[0]!.id).toBe("x");
    const yBefore = before.find((h) => h.id === "y")!.score;

    // Reinforce "y" repeatedly AT THE SAME INSTANT (no clock advance) so additional
    // recent uses raise its base-level + strength without aging every item's log.
    for (let i = 0; i < 5; i += 1) {
      await mem.reinforce("y");
    }

    const after = await mem.retrieve("caching note", 5);
    // Reinforcement flipped the rank: y now outranks x (the testing effect).
    expect(after[0]!.id).toBe("y");
    const yAfter = after.find((h) => h.id === "y")!.score;
    expect(yAfter).toBeGreaterThan(yBefore);

    expect(await mem.reinforce("missing")).toBe(false);
  });

  it("decay lowers an unused item's strength and prunes below the floor", async () => {
    const clock = makeClock();
    const mem = await openMemory({ now: clock.now, strengthFloor: 0.05 });
    await mem.store({ id: "fade", content: "ephemeral working note", tags: ["temp"] });

    const before = (await mem.stats()).meanStrength;
    expect(before).toBeGreaterThan(0);

    // One decay step lowers strength but keeps the item.
    let pruned = await mem.decay();
    expect(pruned).toEqual([]);
    const mid = (await mem.stats()).meanStrength;
    expect(mid).toBeLessThan(before);

    // Repeated decay drives strength below the floor -> the item is pruned.
    for (let i = 0; i < 6; i += 1) {
      pruned = await mem.decay();
      if (pruned.length > 0) break;
    }
    expect(pruned).toContain("fade");
    const stats = await mem.stats();
    expect(stats.count).toBe(0);
    expect(stats.totalForgotten).toBeGreaterThanOrEqual(1);
  });

  it("forget removes by id and by predicate", async () => {
    const mem = await openMemory();
    await mem.store({ id: "keep", content: "keep this one", tags: ["keep"] });
    await mem.store({ id: "drop1", content: "transient alpha", tags: ["transient"] });
    await mem.store({ id: "drop2", content: "transient beta", tags: ["transient"] });

    expect(await mem.forget("drop1")).toBe(true);
    expect(await mem.forget("drop1")).toBe(false); // already gone

    // Predicate: forget everything tagged "transient".
    expect(await mem.forget((r) => r.tags.includes("transient"))).toBe(true);
    const stats = await mem.stats();
    expect(stats.count).toBe(1);
    const hits = await mem.retrieve("keep this", 5);
    expect(hits.map((h) => h.id)).toEqual(["keep"]);
  });

  it("PERSISTS across close + reopen on the same path (durable, DB-backed)", async () => {
    const dbPath = await tempDbPath();
    const clock = makeClock();

    // First instance: store, reinforce, build an association edge, then CLOSE.
    const first = track(await SqliteBrainMemoryBackend.open(dbPath, { now: clock.now }));
    await first.store({ id: "p1", content: "durable lesson about retries", tags: ["retry", "incident"] });
    await first.store({ id: "p2", content: "the backoff window was too small", tags: ["incident"] });
    clock.advance(1000);
    await first.reinforce("p1");
    const firstStats = await first.stats();
    first.close();
    opened.pop(); // drop the closed handle from the afterEach list

    // Second instance: SAME path, fresh object — everything must be there.
    const second = track(await SqliteBrainMemoryBackend.open(dbPath, { now: clock.now }));
    const reopenedStats = await second.stats();
    expect(reopenedStats.count).toBe(2);
    expect(reopenedStats.totalWrites).toBe(firstStats.totalWrites); // counters survived
    expect(reopenedStats.totalReinforcements).toBe(firstStats.totalReinforcements);

    const hits = await second.retrieve("retries incident", 5);
    const p1 = hits.find((h) => h.id === "p1");
    expect(p1).toBeDefined();
    expect(p1!.content).toBe("durable lesson about retries");
    // The use-log survived: p1 was reinforced once before close, so its base-level
    // reflects the extra use (not re-seeded fresh).
    expect(p1!.breakdown.baseLevel!).toBeGreaterThan(0);
    // The association edge (shared "incident" tag) survived: p2 is reachable.
    expect(hits.map((h) => h.id)).toContain("p2");
  });
});

/**
 * Cold-init retry logic (the DETERMINISTIC discriminator).
 *
 * The natural cold-init race is scheduler/load dependent — it fired ~1-in-5
 * under live-fleet load but is unreproducible from a quiet process, so a timing-
 * based test is green-theater (passes on the un-hardened backend). Fault-
 * injecting the retry wrapper's `body` is the real RED-without-fix / GREEN-with-
 * fix: an un-hardened `return body()` fails the lock-then-succeed case
 * immediately. These run on the .ts source (no dist dependency, always run).
 */
describe("runWithColdInitRetry", () => {
  it("retries on a lock error then succeeds (the case busy_timeout misses)", () => {
    let calls = 0;
    const result = runWithColdInitRetry(() => {
      calls += 1;
      if (calls <= 2) {
        throw new Error("database is locked");
      }
      return "ok";
    });
    expect(result).toBe("ok");
    expect(calls).toBe(3); // 2 lock-failures retried, 3rd succeeded
  });

  it("matches SQLITE_BUSY by errstr as well as message", () => {
    let calls = 0;
    const result = runWithColdInitRetry(() => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("ERR_SQLITE_ERROR") as Error & { errstr?: string };
        err.errstr = "database is locked";
        throw err;
      }
      return 42;
    });
    expect(result).toBe(42);
    expect(calls).toBe(2);
  });

  it("rethrows a non-lock error immediately (fail-closed; no retry)", () => {
    let calls = 0;
    expect(() =>
      runWithColdInitRetry(() => {
        calls += 1;
        throw new Error("disk I/O error");
      })
    ).toThrow(/disk I\/O error/);
    expect(calls).toBe(1); // surfaced on the first call — not retried
  });

  it("gives up after the budget on a persistent lock (fail-closed)", () => {
    let calls = 0;
    expect(() =>
      runWithColdInitRetry(() => {
        calls += 1;
        throw new Error("database is locked");
      }, 50) // tiny budget so the test does not busy-wait for 2s
    ).toThrow(/locked/);
    expect(calls).toBeGreaterThan(1); // it DID retry before giving up
  });
});

/**
 * Cold-init race regression (the fleet's shared-brain hazard).
 *
 * WHY worker_threads and not Promise.all: `node:sqlite` is SYNCHRONOUS — a
 * single-process `Promise.all([open, open, ...])` serializes on one thread and
 * each connection finishes (releasing its lock) before the next runs, so it
 * NEVER reproduces the race and would pass even on the un-hardened backend
 * (green theater). True OS-thread parallelism is required: N worker_threads each
 * call `SqliteBrainMemoryBackend.open()` on the SAME fresh DB at once. Without
 * the retry hardening the WAL switch / schema-create returns SQLITE_BUSY
 * ("database is locked") to the losers, bypassing busy_timeout — intermittently
 * 1+ OPEN-FAIL. With the hardening: 0 across many cold runs.
 *
 * The workers import the BUILT dist (a raw Node Worker has no vitest .ts
 * transform), so this test exercises the real compiled `open()`. If dist has not
 * been built yet it is skipped (never a false red on a fresh checkout).
 */
describe("SqliteBrainMemoryBackend cold-init concurrency", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const distModulePath = path.resolve(here, "..", "dist", "sqlite-brain-memory.js");
  const distAvailable = existsSync(distModulePath);

  const runWorkers = async (
    distUrl: string,
    dbPath: string,
    count: number
  ): Promise<{ failures: number; errors: string[] }> => {
    const distUrlJson = JSON.stringify(distUrl);
    const dbPathJson = JSON.stringify(dbPath);
    // Each worker performs a cold open of the shared DB and reports lock failures.
    const workerSource = `
      import { workerData, parentPort } from "node:worker_threads";
      const mod = await import(${distUrlJson});
      try {
        const backend = await mod.SqliteBrainMemoryBackend.open(${dbPathJson});
        backend.close();
        parentPort.postMessage({ ok: true });
      } catch (error) {
        parentPort.postMessage({ ok: false, message: error && error.message ? String(error.message) : String(error) });
      }
    `;
    const results = await Promise.all(
      Array.from({ length: count }, () =>
        new Promise<{ ok: boolean; message?: string }>((resolvePromise) => {
          const worker = new Worker(workerSource, { eval: true });
          worker.once("message", (msg: { ok: boolean; message?: string }) => {
            resolvePromise(msg);
            void worker.terminate();
          });
          worker.once("error", (err: Error) => {
            resolvePromise({ ok: false, message: String(err?.message ?? err) });
          });
        })
      )
    );
    const errors = results.filter((r) => !r.ok).map((r) => r.message ?? "unknown");
    return { failures: errors.length, errors };
  };

  it.skipIf(!distAvailable)(
    "opens one FRESH shared DB from N concurrent worker_threads with 0 OPEN-FAILs (no pre-create)",
    async () => {
      const distUrl = pathToFileURL(distModulePath).href;
      const concurrency = 8;
      // Several fresh-DB rounds: the race is intermittent, so one round can pass by
      // luck even unhardened. Multiple cold rounds make a regression deterministic.
      for (let round = 0; round < 5; round += 1) {
        const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-brain-race-"));
        try {
          const dbPath = path.join(dir, "brain.sqlite"); // FRESH, never pre-created
          const { failures, errors } = await runWorkers(distUrl, dbPath, concurrency);
          expect(errors).toEqual([]);
          expect(failures).toBe(0);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    },
    30_000
  );
});

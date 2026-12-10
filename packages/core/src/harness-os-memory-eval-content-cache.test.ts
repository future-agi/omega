import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  computeCached,
  contentKey,
  JsonlContentCache,
  MemoryContentCache,
  renderContentCacheStats
} from "./harness-os-memory-eval.js";

/**
 * THE SCALE LANE — the cache and batching that decide whether a head-to-head runs on 500 haystacks or
 * on 2 conversations with an asterisk.
 *
 * Every test here asserts a property that a benchmark's CORRECTNESS rests on, not merely its speed:
 * that a cached run and an uncached run return the same values in the same order, that two producers
 * can never be served each other's work, and that a misaligned batch response stops the run instead of
 * silently corrupting the index it feeds.
 */

const scratch = async (): Promise<string> => mkdtemp(path.join(tmpdir(), "omega-content-cache-"));

describe("contentKey — identity of one cached computation", () => {
  it("is stable, and is a pure function of the namespace and the text", () => {
    expect(contentKey("m", "hello")).toBe(contentKey("m", "hello"));
    expect(contentKey("m", "hello")).not.toBe(contentKey("m", "hellO"));
  });

  it("cannot collide across a namespace boundary, which is what stops two arms sharing a leg", () => {
    // Without a separator these two concatenate to the same bytes. A collision here would hand one
    // model's vectors to another model's arm, and nothing downstream could detect it.
    expect(contentKey("ab", "c")).not.toBe(contentKey("a", "bc"));
    expect(contentKey("text-embedding-004", "x")).not.toBe(contentKey("offline-hashing", "x"));
  });
});

describe("computeCached — deduplicate, batch, and stay positional", () => {
  it("returns one value per INPUT, in input order, including repeats", async () => {
    const seen: string[][] = [];
    const { values, stats } = await computeCached(["a", "b", "a", "c", "b"], {
      namespace: "t",
      batchSize: 10,
      compute: async (batch) => {
        seen.push([...batch]);
        return batch.map((text) => text.toUpperCase());
      }
    });
    expect(values).toEqual(["A", "B", "A", "C", "B"]);
    // The work is done ONCE per distinct text even though five were asked for.
    expect(seen).toEqual([["a", "b", "c"]]);
    expect(stats.requested).toBe(5);
    expect(stats.distinct).toBe(3);
    expect(stats.computed).toBe(3);
  });

  it("never sends more than batchSize texts in one call", async () => {
    const sizes: number[] = [];
    const texts = Array.from({ length: 17 }, (_, index) => `text-${index}`);
    const { stats } = await computeCached(texts, {
      namespace: "t",
      batchSize: 5,
      compute: async (batch) => {
        sizes.push(batch.length);
        return batch.map(() => 1);
      }
    });
    expect(sizes).toEqual([5, 5, 5, 2]);
    expect(stats.batches).toBe(4);
  });

  it("a cached run and an uncached run agree value for value — the property the harness rests on", async () => {
    const texts = ["alpha", "beta", "gamma", "alpha"];
    const compute = async (batch: readonly string[]): Promise<readonly number[]> => batch.map((t) => t.length);
    const cold = await computeCached(texts, { namespace: "t", batchSize: 2, compute });
    const cache = new MemoryContentCache<number>();
    await computeCached(texts, { namespace: "t", batchSize: 2, cache, compute });
    let calls = 0;
    const warm = await computeCached(texts, {
      namespace: "t",
      batchSize: 2,
      cache,
      compute: async (batch) => {
        calls += 1;
        return batch.map(() => -1);
      }
    });
    expect(warm.values).toEqual(cold.values);
    expect(calls).toBe(0);
    expect(warm.stats.hits).toBe(3);
    expect(warm.stats.computed).toBe(0);
  });

  it("REFUSES a batch response whose length does not match its input", async () => {
    // The most important assertion in this file. A short or re-ordered response attaches every later
    // value to the wrong record; retrieval still returns plausible neighbours and the benchmark still
    // prints a number, so there is no downstream detector. It must stop here.
    await expect(
      computeCached(["a", "b", "c"], {
        namespace: "t",
        batchSize: 3,
        compute: async (batch) => batch.slice(1).map(() => 0)
      })
    ).rejects.toThrow(/returned 2 values for 3 inputs/);
  });

  it("refuses a batch size that is not a positive integer", async () => {
    await expect(
      computeCached(["a"], { namespace: "t", batchSize: 0, compute: async (b) => b.map(() => 0) })
    ).rejects.toThrow(/batchSize must be a positive integer/);
  });

  it("does not serve one producer's work to another, even for identical text", async () => {
    const cache = new MemoryContentCache<string>();
    await computeCached(["shared"], { namespace: "model-a", batchSize: 1, cache, compute: async () => ["from-a"] });
    const other = await computeCached(["shared"], {
      namespace: "model-b",
      batchSize: 1,
      cache,
      compute: async () => ["from-b"]
    });
    expect(other.values).toEqual(["from-b"]);
    expect(other.stats.hits).toBe(0);
  });
});

describe("JsonlContentCache — a run killed at hour 16 keeps hours 1 to 16", () => {
  it("persists across processes, so a resumed run computes only what is left", async () => {
    const file = path.join(await scratch(), "cache.jsonl");
    const first = await JsonlContentCache.open<number>(file);
    const before = await computeCached(["a", "b"], {
      namespace: "t",
      batchSize: 1,
      cache: first,
      compute: async (batch) => batch.map((text) => text.charCodeAt(0))
    });
    expect(before.stats.computed).toBe(2);

    // A NEW cache object over the same file is what a restarted process sees.
    const reopened = await JsonlContentCache.open<number>(file);
    let calls = 0;
    const after = await computeCached(["a", "b", "c"], {
      namespace: "t",
      batchSize: 1,
      cache: reopened,
      compute: async (batch) => {
        calls += 1;
        return batch.map((text) => text.charCodeAt(0));
      }
    });
    expect(after.values).toEqual([97, 98, 99]);
    expect(after.stats.hits).toBe(2);
    expect(calls).toBe(1);
  });

  it("survives a TORN final line, because that is how a killed process ends", async () => {
    const file = path.join(await scratch(), "torn.jsonl");
    const cache = await JsonlContentCache.open<number>(file);
    await computeCached(["a", "b"], {
      namespace: "t",
      batchSize: 2,
      cache,
      compute: async (batch) => batch.map((text) => text.length)
    });
    const raw = await readFile(file, "utf8");
    await writeFile(file, `${raw}{"k":"deadbeef","v":`, "utf8");

    const reopened = await JsonlContentCache.open<number>(file);
    expect(reopened.size).toBe(2);
    const resumed = await computeCached(["a", "b"], {
      namespace: "t",
      batchSize: 2,
      cache: reopened,
      compute: async () => {
        throw new Error("must not recompute a surviving entry");
      }
    });
    expect(resumed.stats.hits).toBe(2);
  });

  it("writes each entry once, so a repeated flush does not grow the file", async () => {
    const file = path.join(await scratch(), "once.jsonl");
    const cache = await JsonlContentCache.open<number>(file);
    cache.set("k1", 1);
    await cache.flush();
    cache.set("k1", 1);
    await cache.flush();
    await cache.flush();
    const lines = (await readFile(file, "utf8")).split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
  });
});

describe("the stats line", () => {
  it("prints counts a reader can check by hand, and never a derived rate", () => {
    const line = renderContentCacheStats("embed", {
      requested: 122506,
      distinct: 93991,
      hits: 0,
      computed: 93991,
      batches: 1469
    });
    expect(line).toContain("requested=122506");
    expect(line).toContain("distinct=93991");
    expect(line).toContain("calls-avoided=28515");
  });
});

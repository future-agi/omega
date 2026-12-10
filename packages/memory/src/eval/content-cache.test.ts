import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeCached, contentKey, JsonlContentCache, MemoryContentCache, renderContentCacheStats } from "./content-cache.js";

describe("content cache", () => {
  it("keys differ by namespace and text, and are stable sha256 hex", () => {
    expect(contentKey("a", "x")).toMatch(/^[0-9a-f]{64}$/);
    expect(contentKey("a", "x")).toBe(contentKey("a", "x"));
    expect(contentKey("a", "x")).not.toBe(contentKey("b", "x"));
    // the boundary is a newline, so a namespace may not contain one (it would collide with a text that does)
    expect(() => contentKey("a\nb", "c")).toThrow(/must not contain a newline/);
    expect(contentKey("a", "b\nc")).not.toBe(contentKey("a", "bc"));
  });

  it("computes each distinct text once, in batches, and returns values in input order", async () => {
    const calls: string[][] = [];
    const out = await computeCached(["a", "b", "a", "c", "b"], {
      namespace: "n",
      batchSize: 2,
      cache: new MemoryContentCache<number>(),
      compute: async (batch) => {
        calls.push([...batch]);
        return batch.map((t) => t.charCodeAt(0));
      }
    });
    expect(calls).toEqual([["a", "b"], ["c"]]);
    expect(out.values).toEqual([97, 98, 97, 99, 98]);
    expect(out.stats).toEqual({ requested: 5, distinct: 3, hits: 0, computed: 3, batches: 2 });
    expect(renderContentCacheStats("t", out.stats)).toBe("[t] requested=5 distinct=3 cached-hits=0 computed=3 batches=2 calls-avoided=2");
  });

  it("a warm cache computes nothing; a wrong-length compute is refused", async () => {
    const cache = new MemoryContentCache<string>();
    let n = 0;
    const opts = { namespace: "n", batchSize: 10, cache, compute: async (b: readonly string[]) => (n += 1, b.map((t) => t.toUpperCase())) };
    await computeCached(["x", "y"], opts);
    const warm = await computeCached(["y", "x"], opts);
    expect(n).toBe(1);
    expect(warm.values).toEqual(["Y", "X"]);
    expect(warm.stats).toMatchObject({ hits: 2, computed: 0, batches: 0 });
    await expect(computeCached(["new"], { namespace: "n", batchSize: 1, compute: async () => [] })).rejects.toThrow(/returned 0 values for 1 inputs/);
    await expect(computeCached(["q"], { namespace: "n", batchSize: 0, compute: async () => [] })).rejects.toThrow(/batchSize/);
  });

  it("JSONL cache persists across processes (reopen), survives a torn final line and appends only new keys", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-cc-"));
    const file = path.join(dir, "sub", "c.jsonl");
    const a = await JsonlContentCache.open<number[]>(file);
    a.set("k1", [1, 2]);
    a.set("k1", [9, 9]); // first write wins, nothing duplicated on disk
    a.set("k2", [3]);
    await a.flush();
    await a.flush();
    expect((await readFile(file, "utf8")).trim().split("\n")).toHaveLength(2);
    await writeFile(file, '{"k":"k3","v":[4', { flag: "a" }); // torn write from a killed process
    const b = await JsonlContentCache.open<number[]>(file);
    expect(b.size).toBe(2);
    expect(b.get("k1")).toEqual([1, 2]);
    expect(b.get("k3")).toBeUndefined();
  });

  it("flushes per batch so a crash mid-run keeps finished batches", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-cc-"));
    const file = path.join(dir, "c.jsonl");
    const cache = await JsonlContentCache.open<string>(file);
    await expect(
      computeCached(["a", "b", "c", "d"], {
        namespace: "n",
        batchSize: 2,
        cache,
        compute: async (b) => {
          if (b[0] === "c") throw new Error("boom");
          return b.map((t) => `v${t}`);
        }
      })
    ).rejects.toThrow("boom");
    const reopened = await JsonlContentCache.open<string>(file);
    expect(reopened.size).toBe(2);
    expect(reopened.get(contentKey("n", "a"))).toBe("va");
  });
});

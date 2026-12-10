/**
 * The embedding vector cache: it must be exact (a hit equals a recompute, bit for bit), durable
 * across processes, content-addressed per embedder, and harmless when damaged — a cache line that
 * cannot be read costs one re-embed and nothing else.
 */

import { mkdtempSync, existsSync, readFileSync, writeFileSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createMemoryVectorJsonlStore, createMemoryVectorStore, memoryVectorCacheKey } from "./vector-store.js";

function tempFile(name = "vectors.jsonl"): string {
  return join(mkdtempSync(join(tmpdir(), "omega-vectors-")), name);
}

describe("memoryVectorCacheKey", () => {
  it("separates embedders and separates texts", () => {
    expect(memoryVectorCacheKey("model-a", "hello")).toBe(memoryVectorCacheKey("model-a", "hello"));
    // A different model must never collide: its vectors live in a different space entirely.
    expect(memoryVectorCacheKey("model-a", "hello")).not.toBe(memoryVectorCacheKey("model-b", "hello"));
    expect(memoryVectorCacheKey("model-a", "hello")).not.toBe(memoryVectorCacheKey("model-a", "hellO"));
  });
});

describe("in-memory vector store", () => {
  it("stores, reads back, and treats a repeat put as a no-op", () => {
    const store = createMemoryVectorStore();
    store.put("k1", [0.5, -0.25]);
    store.put("k1", [9, 9]);

    expect(store.get("k1")).toEqual([0.5, -0.25]);
    expect(store.get("missing")).toBeUndefined();
    expect(store.size).toBe(1);
  });

  it("copies on write so a caller mutating its array cannot corrupt the cache", () => {
    const store = createMemoryVectorStore();
    const vector = [1, 2, 3];
    store.put("k1", vector);
    vector[0] = 99;

    expect(store.get("k1")).toEqual([1, 2, 3]);
  });
});

describe("JSONL vector store", () => {
  it("writes nothing until a vector is actually cached", () => {
    const filePath = tempFile();
    const store = createMemoryVectorJsonlStore({ filePath });

    expect(store.get("k1")).toBeUndefined();
    expect(existsSync(filePath)).toBe(false);

    store.put("k1", [1, 2]);
    expect(existsSync(filePath)).toBe(true);
  });

  it("carries vectors across processes with exact float round-trip", () => {
    const filePath = tempFile();
    // Values chosen to have no short decimal form: rounding here would drift cosine and could flip a
    // recall's ranking between a warm and a cold cache.
    const vector = [1 / 3, -0.1 - 0.2, Math.PI, 1e-17];
    createMemoryVectorJsonlStore({ filePath }).put("k1", vector);

    const reopened = createMemoryVectorJsonlStore({ filePath });
    expect(reopened.get("k1")).toEqual(vector);
    expect(reopened.size).toBe(1);
  });

  it("survives a corrupt line by skipping it, keeping every readable neighbour", () => {
    const filePath = tempFile();
    const store = createMemoryVectorJsonlStore({ filePath });
    store.put("good-1", [1]);
    store.put("good-2", [2]);
    writeFileSync(filePath, `${readFileSync(filePath, "utf8")}{"k":"torn","v":[1,\n`);

    const reopened = createMemoryVectorJsonlStore({ filePath });
    expect(reopened.get("good-1")).toEqual([1]);
    expect(reopened.get("good-2")).toEqual([2]);
    // The damaged entry is simply absent: a miss, which the read path answers by re-embedding.
    expect(reopened.get("torn")).toBeUndefined();
  });

  it("skips entries whose vector is not a finite number array", () => {
    const filePath = tempFile();
    writeFileSync(
      filePath,
      [
        JSON.stringify({ k: "nan", v: [null] }),
        JSON.stringify({ k: "text", v: "not-a-vector" }),
        JSON.stringify({ k: "ok", v: [0.5] })
      ].join("\n")
    );

    const store = createMemoryVectorJsonlStore({ filePath });
    expect(store.get("nan")).toBeUndefined();
    expect(store.get("text")).toBeUndefined();
    expect(store.get("ok")).toEqual([0.5]);
  });

  it("appends one line per distinct key, never rewriting an existing entry", () => {
    const filePath = tempFile();
    const store = createMemoryVectorJsonlStore({ filePath });
    store.put("k1", [1]);
    store.put("k1", [2]);
    store.put("k2", [3]);

    const lines = readFileSync(filePath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(store.get("k1")).toEqual([1]);
  });
});

describe("owner-only sidecar", () => {
  it("stays 0600 after compaction and tightens a loosened file on append", () => {
    const filePath = tempFile();
    writeFileSync(filePath, "", { mode: 0o644 });
    chmodSync(filePath, 0o644);
    const store = createMemoryVectorJsonlStore({ filePath, maxEntries: 4 });
    store.put("k0", [0]);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    for (let i = 1; i < 30; i += 1) store.put(`k${i}`, [i]);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });
});

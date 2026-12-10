import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./sidecar.ts";

test("maxEntries evicts oldest first; a failing disk degrades to memory and reports once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-"));
  const result = await main(dir);
  assert.deepEqual(result.live, [undefined, [1, 1]], "alpha was evicted, gamma is cached");
  assert.equal(readFileSync(join(dir, "vectors.jsonl"), "utf8").trim().split("\n").length, 3, "the file is append-only");
  assert.equal(result.reloaded, 2, "a reload keeps at most maxEntries, the most recent lines");
  assert.deepEqual(result.broken, { size: 2, hit: [0, 1], errors: ["append"] });
});

test("fsync is off by default and flushes each append when on", async (t) => {
  const fsync = t.mock.method(fs, "fsyncSync");
  syncBuiltinESMExports();
  t.after(() => {
    fsync.mock.restore();
    syncBuiltinESMExports();
  });
  const { createMemoryVectorJsonlStore } = await import("@omega/memory");
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-"));
  createMemoryVectorJsonlStore({ filePath: join(dir, "a.jsonl") }).put("k:1", [1]);
  assert.equal(fsync.mock.callCount(), 0);
  createMemoryVectorJsonlStore({ filePath: join(dir, "b.jsonl"), fsync: true }).put("k:1", [1]);
  assert.equal(fsync.mock.callCount(), 1);
});

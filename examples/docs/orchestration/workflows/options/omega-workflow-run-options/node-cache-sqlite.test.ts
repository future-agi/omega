// A SQLite node cache: the second run of a cached step is a hit, and a database file keeps the entry
// for a later process.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { main } from "./node-cache-sqlite.ts";

test("the second run reuses the first run's output and the tool runs once", async () => {
  const { first, second, lookups } = await main();
  assert.equal(lookups, 1);
  assert.equal(first.status, "succeeded");
  assert.deepEqual(second.output, first.output);
});

test("a database file keeps the entry for a later run", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-node-cache-"));
  try {
    const file = path.join(dir, "cache.db");
    const earlier = await main(file);
    const later = await main(file);
    assert.equal(earlier.lookups, 1);
    assert.equal(later.lookups, 0);
    assert.deepEqual(later.first.output, earlier.first.output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

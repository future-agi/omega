import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./vector-cache.ts";

test("a file log caches vectors beside its file; false and an explicit store change that", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-"));
  const result = await main(dir);
  assert.equal(result.sidecar, true, "the default cache writes events.jsonl.vectors.jsonl");
  const line = JSON.parse(readFileSync(join(dir, "events.jsonl.vectors.jsonl"), "utf8").trim());
  assert.match(line.k, /^my-embedder:[0-9a-f]{64}$/);
  assert.deepEqual(line.v, [0.1, 0.2]);
  assert.equal(result.off, undefined);
  assert.equal(result.sameStore, true);
  assert.equal(result.inMemoryLog, undefined, "a log with no file gets no cache by default");
});

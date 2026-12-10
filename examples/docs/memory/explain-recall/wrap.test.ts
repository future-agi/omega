// The wrapper keeps the whole connector surface of the store it wraps and adds explain.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./wrap.ts";

test("createExplainableMemoryStore forwards search, snapshot and connector detection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-explain-wrap-"));
  try {
    assert.deepEqual(await main(join(dir, "memory.json")), {
      hits: 1,
      explained: 1,
      connector: true,
      hasSnapshot: true
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

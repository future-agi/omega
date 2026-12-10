// A queue reopened on the JSONL log or the SQLite store sees the job; a new in-memory queue does not;
// giving both a file and an event store is refused.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { main } from "./durability.ts";

test("filePath and eventStore persist the queue; neither keeps it in memory", async () => {
  const dir = mkdtempSync(`${tmpdir()}/omega-docs-queue-store-`);
  try {
    const { reopened, both } = await main(dir);
    assert.deepEqual(reopened, { jsonl: 1, sqlite: 1, memory: 0 });
    assert.equal(both, "WorkQueue cannot use both filePath and eventStore persistence.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

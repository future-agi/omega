// The repeat submission is deduped; the job fails, is held back for its backoff, fails again and is
// dead-lettered (maxAttempts 1 allows one retry); a queue reopened on the log sees the same state.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./work-queue.ts";

test("enqueue, lease, fail with backoff, dead-letter, and replay from the log", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-queue-"));
  try {
    const { first, repeat, log, reopened } = await main(join(dir, "queue.jsonl"));
    assert.equal(first.deduped, false);
    assert.equal(repeat.deduped, true);
    assert.equal(repeat.item.id, first.item.id);
    assert.deepEqual(log, [
      "attempt 1: queued",
      "lease right away: nothing",
      "attempt 2: dead",
      "lease right away: nothing",
      "reopened: 1 job(s), dead-lettered: invoice-42"
    ]);
    assert.deepEqual(reopened.listEvents().map((e) => e.type), ["enqueued", "leased", "failed", "leased", "dead_lettered"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

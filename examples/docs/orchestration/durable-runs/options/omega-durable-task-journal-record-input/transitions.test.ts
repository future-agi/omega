// The record keeps its id and creation time across the update, takes the result and rollback refs,
// and refuses both an illegal transition and a changed input under the same key.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./transitions.ts";

test("journal records move forward only, and keep their identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-journal-"));
  try {
    const { started, done, refused, stored } = await main(join(dir, "journal.json"));
    assert.equal(done.recordId, started.recordId);
    assert.equal(done.createdAt, "2026-09-25T09:00:00.000Z");
    assert.equal(done.updatedAt, "2026-09-25T09:00:02.000Z");
    assert.match(started.recordId, /^dtjr-[0-9a-f]{16}$/);
    assert.equal(stored!.status, "succeeded");
    assert.deepEqual(stored!.rollbackRefs, { rollbackBundleId: "recall:M-1" });
    assert.equal(refused[0], "Omega durable-task journal transition conflict for invoice-2026-09:send: cannot replace succeeded with failed.");
    assert.match(refused[1]!, /^Omega durable-task journal identity conflict for invoice-2026-09:send: existing identity [0-9a-f]+ differs from [0-9a-f]+\.$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

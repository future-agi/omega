// A file-backed ledger reloads, keeps refusals, and its chain check catches an edit; a store of your
// own gets each entry sealed; `filePath` and `entryStore` together are refused.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPromotionLedger } from "@omega/core";
import { main } from "./ledger.ts";

test("file, memory and custom stores, and an edit the chain catches", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = main(dir);
  assert.equal(result.reopenedSize, 2, "a new ledger on the same file reloads both decisions, the refusal too");
  assert.equal(result.inMemorySize, 0);
  assert.equal(result.customSaved, 1);
  assert.deepEqual(result.afterEdit, {
    valid: false, checkedEntries: 1, legacyPrefix: 0, brokenAtSeq: 1, reason: "content_hash_mismatch"
  }, "verifyChain re-reads the file, so an edit made after writing is caught");
  assert.deepEqual(result.offline, { valid: true, checkedEntries: 1, legacyPrefix: 0 });
});

test("filePath and entryStore cannot be combined", () => {
  assert.throws(
    () => createPromotionLedger(() => "2026-09-24T10:10:00.000Z", { filePath: "x.jsonl", entryStore: { load: () => [], append: () => {} } }),
    /PromotionLedger cannot use both filePath and entryStore persistence\./
  );
});

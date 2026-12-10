// --receipt-store and --rollback-store move the records out of .omega/; a receipt can be named by
// its id in that store; --commit is --mode apply and `preview` is a dry run; --save-proof writes a
// proof receipt to .omega/proof-receipts.json with --proof-source; the impact JSON is recorded;
// --no-receipt runs a cycle without recording a receipt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stores-and-aliases.ts";

test("stores, ids and short forms", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, files, proofs, receiptStore } = await main();
  const shown = runs.slice(3);
  assert.ok(shown.every((run) => run.status === 0));
  assert.deepEqual(files, { receipts: true, rollbacks: true, defaultReceipts: false, proofs: true });

  const [receipt] = (receiptStore as { memoryConsolidationReceipts: Array<Record<string, unknown>> }).memoryConsolidationReceipts;
  assert.deepEqual(receipt?.conflictImpact, { open: 0 });
  assert.deepEqual(receipt?.retentionImpact, { pruned: 0 });

  assert.match(shown[2]!.stdout, /apply: applied\/apply/, "--commit");
  assert.match(shown[3]!.stdout, /rollback apply: ready\/dry_run; .* proof opr-/, "preview is a dry run");
  const [proof] = (proofs as { records: Array<{ source: string; tags: string[] }> }).records;
  assert.equal(proof?.source, "nightly-job");
  assert.match(shown[5]!.stdout, /^memory consolidation cycle: planned;/, "no receipt, so the cycle is only planned");
});

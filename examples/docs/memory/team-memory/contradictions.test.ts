// The two rules become one brief a machine may not decide; a person's resolution writes one
// updates link with the validity window and a receipt; both rules stay stored; the as-of read
// returns the rule that was valid on each date.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./contradictions.ts";

test("contradiction brief, human resolution, as-of read", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { brief, forReviewer, result, stored } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "basis token-fingerprint, overlap 0.8",
    "machine can decide: false",
    "differs: [10] vs [50]",
    "links written: 1",
    "believed on 2026-06-01: Vendor invoices above 10,000 USD need a second approver.",
    "believed on 2026-08-01: Vendor invoices above 50,000 USD need a second approver."
  ]);
  assert.match(brief.id, /^contra_[0-9a-f]{16}$/);
  assert.match(forReviewer, /^contradiction contra_[0-9a-f]{16} \[org\] basis=token-fingerprint overlap=0\.8\n/);
  assert.match(forReviewer, /\n {2}options: newer_supersedes_older \| older_stands_reject_newer \| both_valid_different_context \| both_wrong_reject_both \| escalate$/);
  assert.equal(result.edges.length, 1);
  assert.equal(result.edges[0]!.kind, "updates");
  assert.equal(result.edges[0]!.metadata.validFrom, "2026-07-01T00:00:00.000Z");
  assert.equal(result.receipt.decidedBy.id, "dana@acme");
  assert.equal(result.receipt.note, "The threshold was raised at the July board meeting.");
  assert.equal(stored, 2, "both statements are kept");
});

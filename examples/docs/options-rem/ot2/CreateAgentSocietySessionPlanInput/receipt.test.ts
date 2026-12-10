// `now` decides which context leases count as expired (generatedAt unless set); the receipt id is
// derived from the receipt's content, metadata included, unless receiptId names it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./receipt.ts";

test("generatedAt, now, receiptId and metadata on a society session receipt", async () => {
  const result = await main();
  assert.equal(result.morning, "ready: none", "the lease is still valid at 11:00");
  assert.equal(result.evening, "blocked: context_lease_invalid", "expired at 12:00, judged at 18:00");
  assert.equal(result.asOfMorning, "ready: none", "now overrides generatedAt for the lease check");
  assert.equal(result.derivedId, "agent-society-resolution-<16 hex digits>");
  assert.equal(result.sameInputSameId, true);
  assert.equal(result.metadataChangesTheId, true);
  assert.deepEqual(result.recorded, { run: "nightly" });
  assert.equal(result.named, "board-2.4.0-receipt");
});

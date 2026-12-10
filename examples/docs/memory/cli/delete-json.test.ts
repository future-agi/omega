// --json prints { store, receipt, receiptOut }; --receipt-out writes the same receipt object to a file.
// The text line's `sha256=` is the first 12 hex characters of the receipt's `contentSha256`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./delete-json.ts";

test("the JSON erasure receipt", async (t) => {
  t.mock.method(console, "log", () => {});
  const { erase, file, transcript } = await main();
  assert.equal(erase.status, 0);
  const printed = JSON.parse(erase.stdout) as { receipt: Record<string, unknown>; receiptOut: string };
  assert.equal(printed.receiptOut, "receipt.json");
  assert.deepEqual(printed.receipt, file, "the file holds the printed receipt");
  assert.match(String(file.contentSha256), /^[0-9a-f]{64}$/);
  assert.equal(file.protocol, "omega-memory-deletion/v0");
  assert.equal(file.verified, true);
  assert.equal(file.reason, "erasure request");
  assert.equal(file.requestedBy, "dpo@acme.example");
  assert.match(transcript, /"contentSha256": "<64 hex>"/);
});

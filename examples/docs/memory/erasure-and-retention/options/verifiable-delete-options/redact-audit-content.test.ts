import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./redact-audit-content.ts";

test("redactAuditContent scrubs the operation log; declining it, or a store that cannot, leaves the content", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { scrubbed, kept, unable, logs } = await main();

  assert.equal(scrubbed.auditEntriesRedacted, 1);
  assert.equal(scrubbed.auditContentResidual, false);
  assert.equal(logs["default"], false);

  // Retained audit content prevents certification even when live records and links are gone.
  for (const receipt of [kept, unable]) {
    assert.equal(receipt.verified, false);
    assert.equal(receipt.auditEntriesRedacted, 0);
    assert.equal(receipt.auditContentResidual, true);
  }
  assert.equal(logs["redactAuditContent: false"], true);
  assert.equal(logs["store without redaction"], true);
  assert.equal(log.mock.calls.length, 3);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./recall.ts";

test("tombstoned and redacted events are dropped with a reason; the budget drops whole items", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const pack = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "packed: Ada prefers email.",
    "dropped: redacted",
    "dropped: tombstoned",
    "dropped: budget"
  ]);
  assert.equal(pack.items.length, 1);
  assert.equal(pack.items[0]!.content, "Ada prefers email.");
  assert.equal(pack.items[0]!.citation.tier, "unverified");
  assert.ok(pack.tokensUsed <= 60);
  assert.ok(!JSON.stringify(pack).includes("555 0100"), "redacted content never enters the pack");
});

// Anchoring a log of your own, keyless: the real anchor writer, reader and extension check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./anchor.ts";

test("truncation falls short of the anchor, and an edited anchor does not authenticate", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { entries } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "as written: extends the anchor",
    "newest entry removed: shorter than the anchor",
    "anchor edited to match: anchor invalid"
  ]);
  assert.equal(entries.length, 3);
  assert.equal(entries[1]!.previousHash, entries[0]!.hash, "the log is hash-chained");
});

// The composition root, keyless: createHarnessOs on a temporary directory, then a second boot on the
// same directory.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./harness-os.ts";

export const EXPECTED = [
  "receipt passed, decision promote",
  "patch stored as be212110919a",
  'processes: {"processes":1,"running":1,"stopped":0}',
  'promotions: {"decisions":1,"promoted":1,"rejected":0}',
  'artifacts: {"artifacts":1,"totalBytes":20,"available":true}',
  "society ledger: 1 event(s)"
];

test("every part keeps its state across a reboot on the same directory", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.receipt.verifier.id, "harness-os-command-oracle");
  assert.equal(result.decision.decision, "promote");
});

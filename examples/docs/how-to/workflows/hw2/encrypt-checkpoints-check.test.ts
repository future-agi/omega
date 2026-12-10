// Pins the lines the "Check that it works" output block of "Encrypt checkpoints at rest" shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./encrypt-checkpoints-check.ts";

test("the check prints the sealed file, the read back, the resume and the rotated key id", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  const printed = log.mock.calls.map((call) => String(call.arguments[0])).join("\n");
  assert.equal(printed, [
    "stored run status: waiting",
    "order id in the file: no",
    "key id in the file: 2026-11",
    "order id read back: order-1042",
    "resumed run: succeeded",
    "key id after a rotated write: 2026-12"
  ].join("\n"));
});

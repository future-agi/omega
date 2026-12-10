// maxFiles bounds how many matching files are stored; an aborted signal stops verification staging
// with the signal's own reason, before any copy is made.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./artifacts.ts";

test("maxFiles caps the collection and an aborted signal stops staging", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "collected: 3 without maxFiles, 2 with maxFiles 2",
    "verification attempt: verification cancelled by the operator"
  ]);
});

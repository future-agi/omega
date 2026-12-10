// Options of validateTerminalBenchTask: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tb-validate.ts";

export const EXPECTED = [
  "worker's harness:   pass",
  "untouched harness:  fail, pristineGraded true",
  "testTimeoutMs 500:  fail, timedOut true",
];

test("a rewritten harness passes unless you grade from the untouched copy; a slow test times out", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

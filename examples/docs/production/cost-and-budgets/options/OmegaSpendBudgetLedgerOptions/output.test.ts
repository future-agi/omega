// The output script prints each example's lines, with every recorded reply used.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXAMPLES, main } from "./output.ts";

test("carry-over prints the three ledgers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main("carry-over");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), result);
});

test("hooks prints the journal of a working run, then of a run whose journal is down", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main("hooks");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "reserve tenant-acme:attempt:1 $0.009995",
    "settle tenant-acme:attempt:1 completed $0.000540",
    "run failed: spend journal unavailable"
  ]);
  assert.deepEqual(Object.keys(EXAMPLES), ["carry-over", "hooks"]);
});

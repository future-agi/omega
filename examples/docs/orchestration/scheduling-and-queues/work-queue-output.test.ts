// Pins what the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./work-queue-output.ts";

test("the output script prints each attempt and the reopened queue", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [[
    "attempt 1: queued",
    "lease right away: nothing",
    "attempt 2: dead",
    "lease right away: nothing",
    "reopened: 1 job(s), dead-lettered: invoice-42"
  ].join("\n")]);
});

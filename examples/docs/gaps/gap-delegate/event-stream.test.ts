// The worker event stream parser, keyless: chunks are fed by hand, as a worker runtime feeds a
// process's stdout and stderr.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./event-stream.ts";

export const EXPECTED = [
  'event 1: progress "editing src/price.js" (stdout)',
  'event 2: result "done" (stdout)',
  "error on stderr line 1: OMEGA_EVENT: {not json}",
  'error on stdout line 4: OMEGA_TURN {"kind":"result","content":"done again"}',
  "onEvent saw: progress, result"
];

test("split lines join, unprefixed lines are ignored, bad payloads and overflow are errors", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const parser = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(parser.errors[1]?.reason, "worker runtime event limit exceeded (2)");
  assert.equal(parser.events[0]?.prefix, "OMEGA_TURN");
});

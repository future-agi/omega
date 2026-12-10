// Pins the lines the team example's output and "What the reviewer sees" blocks show.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as modelView } from "./team-builds-tools-model-view.ts";
import { main } from "./team-builds-tools-output.ts";

test("the output script prints the team report", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  const lines = log.mock.calls.map((call) => call.arguments[0] as string);
  assert.equal(lines.length, 9);
  assert.equal(lines[0], "analyst called: fetch_latency (failed), fetch_latency, forge_tool, forge_tool (refused), p95_latency");
  assert.equal(lines[5], "p95_latency health: 2 calls, 0 errors, 0 empty");
  assert.match(lines[8]!, /^skill: p95_latency\s+mastery 0\.75 .*\(2✓\/0✗\)$/);
});

test("the model view prints the reviewer's first request", async () => {
  const lines = await modelView();
  assert.equal(lines[0], "tools: fetch_latency, p95_latency");
  assert.equal(lines[2], "  Recheck latency claims with your tools. Do not write code.");
  assert.match(lines.at(-1)!, /^ {2}\[TOOL-SKILL\] "fetch_latency" tends to FAIL/);
});

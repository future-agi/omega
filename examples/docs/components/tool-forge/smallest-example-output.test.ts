// Pins the lines the Tool forge page's first output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-output.ts";

const CLOSING = [
  'improved: tools offered that compute p95_latency 0 -> 1 (request 1 -> request 4), its call ok=true returned {"p95":400}',
  "gate: forge test gate pass (round 1 of 1: 2 of 2 tests passed, 0 failed, signature verified true, adopted true)",
  "rollback: (forgeResult.result as ForgeLoopResult).rollback() -> unregisters forged tool p95_latency (returned true; " +
    "its first version, so no prior version id) and restores the forge's prior toolset: none"
];

test("the output script prints what the example prints", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "called forge_tool: ok=true",
    "called p95_latency: ok=true",
    'p95_latency returned {"p95":400}',
    "adopted tools: p95_latency",
    "answer: The p95 latency is 400 ms.",
    ...CLOSING
  ]);
});

test("the output ends with what improved, the forge's test gate and the rollback call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await main();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines.slice(-3), CLOSING);
  // The rollback line is true: the forge no longer holds the tool it adopted.
  assert.deepEqual(run.result.forge.registeredTools(), []);
  log.mock.restore();
  for (const line of lines.slice(-3)) process.stdout.write(`${line}\n`);
});

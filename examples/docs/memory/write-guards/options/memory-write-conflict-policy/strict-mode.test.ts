import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./strict-mode.ts";

test("strict mode rejects automatic writes while a contradiction is open; review mode admits them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const results = await main();

  assert.deepEqual(results["no policy"], { written: true, gate: "not consulted", reason: "" });
  assert.equal(results["review"]!.written, true);
  assert.equal(results["review"]!.gate, "memory.write.admitted");
  assert.equal(results["strict"]!.written, false);
  assert.equal(results["strict"]!.gate, "memory.write.rejected");
  assert.match(results["strict"]!.reason, /1 open contradiction\(s\) exceed budget 0/);
  // A contradiction cluster is high risk, and that gate fails too, so raising the budget alone
  // does not admit the write in strict mode.
  assert.equal(results["strict, maxOpenContradictions 1"]!.written, false);
  assert.doesNotMatch(results["strict, maxOpenContradictions 1"]!.reason, /exceed budget/);
  assert.match(results["strict, maxOpenContradictions 1"]!.reason, /high-risk conflict cluster/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "no policy: user message written true, trace not consulted",
    "review: user message written true, trace memory.write.admitted",
    "strict: user message written false, trace memory.write.rejected",
    "strict, maxOpenContradictions 1: user message written false, trace memory.write.rejected"
  ]);
});

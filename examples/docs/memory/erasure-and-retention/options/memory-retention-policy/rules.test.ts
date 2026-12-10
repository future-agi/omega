import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rules.ts";

test("each rule sweeps its own scope kind: age, count overflow and tier floor", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { report, log: memory } = await main();

  assert.deepEqual(report.examined, ["chat-may", "chat-sep", "pref-1", "pref-2", "pref-3", "draft"]);
  assert.deepEqual(report.tombstoned, ["chat-may", "pref-1", "draft"]);
  assert.deepEqual(report.skipped, ["chat-sep", "pref-2", "pref-3"]);
  assert.deepEqual(report.exempt, []);
  assert.equal(memory.isDeleted("chat-may"), true);
  assert.equal(memory.isDeleted("chat-sep"), false);
  assert.equal(memory.verifyChain().ok, true);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "chat-may: retention policy (session): maxAgeMs 7776000000 exceeded",
    "pref-1: retention policy (user): maxEvents 2 overflow",
    "draft: retention policy (workspace): below tierFloor durable",
    "kept: chat-sep, pref-2, pref-3"
  ]);
});

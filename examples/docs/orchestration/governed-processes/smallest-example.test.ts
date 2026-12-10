// The smallest governed process: it ends `stopped`, its check passes and is promoted, its spend is
// on the record, and with a rootDir the process table and memory log are written to disk.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./smallest-example.ts";

test("the process stops, its check passes and is promoted, and its state is on disk", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { root, result } = await main();

  assert.equal(result.record.status, "stopped");
  assert.deepEqual(result.value, { check: "passed" });
  assert.equal(result.error, undefined);
  assert.equal(result.receipts.length, 1);
  assert.equal(result.receipts[0]!.verifier.id, "harness-os-command-oracle");
  assert.deepEqual(result.promotions.map((decision) => decision.decision), ["promote"]);
  assert.equal(result.record.spend.costUsd, 0.01);

  assert.ok(existsSync(join(root, "state", "process", "kernel.snapshot.json")));
  assert.match(readFileSync(join(root, "state", "memory", "events.jsonl"), "utf8"), /status written/);
  assert.match(readFileSync(join(root, "state", "promotion", "decisions.jsonl"), "utf8"), /"decision":"promote"/);

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "status: stopped",
    'value: {"check":"passed"}',
    "spent: $0.01 of $0.05",
    "promotion: promote"
  ]);
});

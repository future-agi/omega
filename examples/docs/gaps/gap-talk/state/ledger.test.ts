// The society ledger: incremental reads, the failure check, the digest and a round trip through
// JSON; empty fields, unknown kinds and a corrupt payload are refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SocietyLedger } from "@omega/core";
import { main } from "./ledger.ts";

export const EXPECTED = [
  "entries after e0: e1, e2",
  "skip the ALTER TABLE approach: true",
  [
    "SOCIETY LEDGER — what the society already knows (build on this; do NOT repeat a recorded failure):",
    "  • [result] reviewer: batched backfill ran in 6 min",
    "  • [decision] coder: backfill in batches of 10,000 (refs: e1)",
    "  • [failure] coder: ALTER TABLE locked orders for 40 s in staging",
    ""
  ].join("\n")
];

test("post, read since, check failures, digest and reload", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { nextRun, ledger } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(nextRun.size, 4, "the reloaded ledger kept its entries and numbering");
  assert.equal(nextRun.read({ kind: "result" })[0]!.id, "e3");
  assert.equal(ledger.read({ author: "coder" }).length, 2);
  assert.equal(nextRun.digest({ kinds: ["finding"] }).includes("4.2M rows"), true);
});

test("the ledger refuses empty fields, unknown kinds and corrupt payloads", () => {
  const ledger = new SocietyLedger();
  assert.throws(() => ledger.append({ author: " ", kind: "finding", content: "x" }), /author is required/);
  assert.throws(() => ledger.append({ author: "a", kind: "finding", content: "" }), /content is required/);
  assert.throws(
    () => ledger.append({ author: "a", kind: "rumour" as "finding", content: "x" }),
    /invalid kind 'rumour'/
  );
  assert.throws(() => SocietyLedger.load(JSON.stringify({ v: 2, entries: [] })), /unrecognized or corrupt/);
  assert.equal(ledger.digest(), "", "an empty ledger renders nothing");
});

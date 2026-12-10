// The governed runtime page: both processes pass through `starting` and `running`; the verified
// one ends `stopped` with a promoted receipt, and the one that crosses its budget ends `killed`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./governed-runtime.ts";

test("a harness runs processes through the lifecycle and records how each one ended", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { written, scanned, table } = await main();

  // The verified process: the command oracle's receipt passes and the harness promotes it.
  assert.equal(written.record.status, "stopped");
  assert.equal(written.receipts[0]?.status, "passed");
  assert.equal(written.receipts[0]?.verifier.kind, "execution");
  assert.equal(written.receipts[0]?.verifier.trustTier, "strong");
  assert.equal(written.promotions[0]?.decision, "promote");

  // The budget: the third $0.02 charge crosses $0.05, the kernel kills the process, and `main`
  // unwinds with a `budget_exceeded` error instead of finishing its loop.
  assert.equal(scanned.record.status, "killed");
  assert.equal(scanned.record.endReasonCategory, "budget");
  assert.equal((scanned.error as { code?: string } | undefined)?.code, "budget_exceeded");
  assert.ok(Math.abs(scanned.record.spend.costUsd - 0.06) < 1e-9);
  assert.equal(scanned.receipts.length, 0);

  // Every transition is an event in the process record, in order.
  const kinds = scanned.record.events.map((event) => event.type);
  assert.deepEqual(kinds.slice(0, 2), ["spawned", "started"]);
  assert.equal(kinds.at(-1), "killed");
  assert.ok(kinds.includes("pressure"));

  // The process table outlives both runs: it is what the next boot on the same rootDir reads.
  assert.deepEqual(table.map((p) => [p.identity.role, p.status]), [["note-writer", "stopped"], ["page-scanner", "killed"]]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "note-writer: starting -> running -> stopped",
    "  receipt passed, decision promote",
    "page-scanner: starting -> running -> killed (budget)",
    "process table: note-writer=stopped, page-scanner=killed"
  ]);
});

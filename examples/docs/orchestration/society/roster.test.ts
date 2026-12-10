// The declared roster: members become processes, assign picks the least-loaded member, a work item
// must be started before it completes, every move is a ledger event, and a durable society is listed.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./roster.ts";

test("roster, assignments and ledger", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { root } = await main();
  rmSync(root, { recursive: true, force: true });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "roster: researcher (capacity 2), implementer (capacity 1)",
    "release-crew-work-1: researcher",
    "release-crew-work-2: implementer",
    "ledger: spawn, admit, spawn, admit, assign, assign, start, complete",
    "durable societies: release-crew"
  ]);
});

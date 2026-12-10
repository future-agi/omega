// ap-bot reads the team node and its own node, never the audit bot's; the lead's inherited grant
// reaches every node below the team; and each write is recorded against the principal that made it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./team-service.ts";

test("grants decide what each principal reads and writes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { view, tree } = await main();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "ap-bot sees org:acme/team:finance: Quarter close is on the 3rd business day.",
    "ap-bot sees org:acme/team:finance/agent:ap-bot: INV-204 for 62,000 USD was paid with one approver.",
    "MMS_ACCESS_DENIED: Read denied: no read grant for ap-bot.",
    "dana may write org:acme/team:finance/agent:audit-bot: true, inherited from org:acme/team:finance"
  ]);
  assert.deepEqual(view.entries.map((entry) => [entry.producerId, entry.source, entry.kind]), [
    ["dana", "user", "lesson"],
    ["ap-bot", "user", "observe"]
  ]);
  assert.deepEqual(
    tree.map((row) => [row.path, row.kind, row.memoryCount, row.grantCount]),
    [
      ["org:acme", "org", 0, 0],
      ["org:acme/team:finance", "team", 1, 2],
      ["org:acme/team:finance/agent:ap-bot", "agent", 1, 1],
      ["org:acme/team:finance/agent:audit-bot", "agent", 1, 0]
    ]
  );
});

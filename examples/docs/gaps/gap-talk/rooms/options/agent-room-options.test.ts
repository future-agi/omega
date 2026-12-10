// AgentRoomOptions: each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./agent-room-options.ts";

export const EXPECTED = [
  "named: sprint-12-review; minted: ir_<uuid> true, distinct true",
  "members: lead, worker",
  "intent with no defaultIntent: request; with \"status\": status",
  "night-shift claims {\"task\":\"rotate the logs\"}: claimed"
];

test("sessionId, participants, defaultIntent and mailboxStore", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.named, "sprint-12-review");
  assert.match(result.minted[0]!, /^ir_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    "a minted id is ir_ and a random UUID");
  assert.notEqual(result.minted[0], result.minted[1]);
  assert.deepEqual(result.members, ["lead", "worker"]);
  assert.equal(result.plainIntent, "request", "the default intent is request");
  assert.equal(result.statusIntent, "status");
  assert.deepEqual(result.claimed, { task: "rotate the logs" }, "a second store on the same file claims it");
  assert.equal(result.claimedStatus, "claimed");
});

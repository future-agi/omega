// The format example: one stamped record (provenance present) and one written with only an actor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./format.ts";

test("the stamped record carries provenance; the unstamped one is counted as unattributed", async (t) => {
  t.mock.method(console, "log", () => {});
  const explanation = await main();
  assert.equal(explanation.unattributedCount, 1);
  assert.equal(explanation.surfaced[0]!.provenance?.writerAgentId, "support-bot");
  assert.equal(explanation.surfaced[1]!.provenanceMissing, true);
  assert.equal(explanation.surfaced[1]!.writeChain[0]?.actorUserId, "ops");
});

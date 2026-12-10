import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lessons.ts";

test("a lesson lands in agent scope, demoted, deduplicated and expiring", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { outcomes, first, days, briefHours, inWorkspace, inAgent } = await main();

  assert.deepEqual(outcomes.map((r) => r.outcome), ["stored", "refreshed", "refreshed"]);
  assert.equal(outcomes[2]!.occurrences, 3);
  assert.equal(first?.scope, "agent");
  assert.equal(first?.importance, 0.45, "0.9 is halved into the operational band");
  assert.deepEqual(first?.tags, ["operational-lesson", "filesystem"]);
  assert.equal(first?.metadata?.toolName, "file_list");
  assert.equal(days, 14);
  assert.equal(briefHours, 1);
  assert.equal(inWorkspace.length, 0);
  assert.equal(inAgent.length, 1);
  assert.equal(log.mock.calls.length, 5);
});

// "Memory in agents": answer on a fixed day with the run option currentDate. The example runs when it is imported, so the test imports it
// inside a replay. The run is accepted and reaches the model with the user's question; the page says currentDate adds no date line to a
// run that recalled nothing, and this one has an empty store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "./replies.ts";

test("a run with currentDate is accepted, and with nothing recalled the prompt has no date line", async () => {
  const exchanges = [answer("01", "Nothing in memory.", { userIncludes: ["What did Ana start last week?"] })];
  const { requests } = await withReplay({ exchanges }, () => import("./current-date.ts"));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.view.system.startsWith("Answer from memory."), true);
  assert.doesNotMatch(requests[0]!.view.system, /Current date \(UTC\)/);
});

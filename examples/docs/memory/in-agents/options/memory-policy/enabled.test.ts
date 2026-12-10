// enabled: true recalls the stored fact and writes the turn; enabled: false does neither, even with
// both write flags set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./enabled.ts";

test("enabled switches recall and the automatic writes together", async () => {
  const exchanges = [answer("01", "Your gate is B12."), answer("02", "I have no gate noted.", { system: "Answer in one sentence." })];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.match(requests[0]!.view.system, /Memory context[\s\S]*Ada's gate is B12\./);
  assert.equal(requests[1]!.view.system, "Answer in one sentence.");
  assert.equal(result.on.memoriesRecalled?.length, 1);
  assert.equal(result.on.memoriesWritten.length, 2);
  assert.equal(result.off.memoriesRecalled, undefined);
  assert.deepEqual(result.off.memoriesWritten, []);
  assert.equal(result.stored.length, 3, "the seeded fact plus the two records of the enabled run");
});

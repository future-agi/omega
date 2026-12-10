// A call-level `output` replaces the agent's contract in the prompt and in validation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { reply } from "../../replies.ts";
import { main } from "./call-output.ts";

test("the call's contract replaces the agent's, and the run options apply", async () => {
  const exchanges = [reply('{"category":"bug"}', "01"), reply('{"priority":2}', "02")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.agentContract.value, { category: "bug" });
  assert.deepEqual(result.priorityOnly.value, { priority: 2 });
  assert.match(requests[0]!.view.system, /"category"/);
  assert.match(requests[1]!.view.system, /"priority"/);
  assert.doesNotMatch(requests[1]!.view.system, /"category"/, "the model sees one contract, the call's");
  assert.equal(requests[1]!.view.system.split("Structured output contract:").length, 2);
  assert.equal(result.priorityOnly.run.sessionId, "ticket-7");
});

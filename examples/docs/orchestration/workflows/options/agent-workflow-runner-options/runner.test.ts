// With one agent, the step that names none runs it; with two, the step fails and says what it needs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./runner.ts";

test("a step with no agent uses the only registered agent", async () => {
  const exchanges = [replyExchange(MODELS.openai, { text: "A superstep is one round of ready steps." })];
  const { result } = await withReplay({ exchanges }, main);
  assert.equal(result.single.status, "succeeded");
  assert.equal(result.single.output, "A superstep is one round of ready steps.");
  assert.equal(result.ambiguous.status, "failed");
  assert.deepEqual(result.ambiguous.output, { error: "Workflow node answer requires config.agent or config.agentId." });
});

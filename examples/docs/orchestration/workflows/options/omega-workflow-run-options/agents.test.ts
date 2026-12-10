// Without the agent the step fails with "references unknown agent"; with `agents` it runs, and the
// agent's tool is now registered on the app, so the model is offered it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./agents.ts";

test("agents adds agents to one run and registers their tools", async () => {
  const exchanges = [replyExchange(MODELS.openai, { text: "billing" }, { tools: ["lookup_account"] })];
  const { result } = await withReplay({ exchanges }, main);
  assert.equal(result.missing.status, "failed");
  assert.deepEqual(result.missing.output, { error: "Workflow node classify references unknown agent: classifier" });
  assert.equal(result.withAgent.status, "succeeded");
  assert.equal(result.withAgent.output, "billing");
  assert.equal(result.registered, true);
});

// By id, the node holds `agentId` and the agent travels in the defineWorkflow result, not in the
// graph: the bare graph fails on an app that lacks it. Inline, the node holds the spec and runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./inline.ts";

test("inline carries the agent spec inside the graph", async () => {
  const exchanges = [replyExchange(MODELS.openai, { text: "billing" }, { userIncludes: ["I was charged twice."] })];
  const { result } = await withReplay({ exchanges }, main);
  assert.deepEqual(result.byId.workflow.nodes[1]!.config, { agentId: "triage" });
  assert.equal(result.byId.agents.length, 1);
  assert.equal((result.inline.workflow.nodes[1]!.config!.agent as { id: string }).id, "triage");
  assert.equal(result.inline.agents.length, 0);

  assert.equal(result.unknown.status, "failed");
  assert.deepEqual(result.unknown.output, { error: "Workflow node triage references unknown agent: triage" });
  assert.equal(result.carried.status, "succeeded");
  assert.equal(result.carried.output, "billing");
});

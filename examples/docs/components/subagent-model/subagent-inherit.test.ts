import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./subagent-inherit.ts";

test("inherit routes the researcher to the parent's model registered on the child app", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, main);
  const { output, leadModel, inheritedModel, defaultModel } = result;

  assert.deepEqual(requests, []);
  assert.deepEqual(output.subagentModel, { policy: "inherit", effective: MODELS.mistral });
  assert.deepEqual(output.toolResults[0]?.content, {
    answer: "A waggle dance.", model: MODELS.mistral
  });
  assert.deepEqual([leadModel.calls, inheritedModel.calls, defaultModel.calls], [2, 1, 0]);
  assert.equal(inheritedModel.id, leadModel.id);
  assert.equal(inheritedModel.requests[0]?.agent.id, "researcher");
  assert.deepEqual(inheritedModel.requests[0]?.messages.filter((message) => message.role === "user")
    .map((message) => message.content), ["How do bees share locations?"]);
});

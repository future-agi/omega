import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaSubagentModelError } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./subagent-allowed-list.ts";

test("allowed-list rejects an unlisted id before dispatch and runs a listed id", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, main);
  const { refusal, callsAfterRefusal, output, leadModel, cheapModel, defaultModel } = result;

  assert.deepEqual(requests, []);
  assert.ok(refusal instanceof OmegaSubagentModelError);
  assert.equal(refusal.code, "subagent_model_not_allowed");
  assert.equal(refusal.model, MODELS.google);
  assert.deepEqual(refusal.allowedModelIds, [MODELS.openai]);
  assert.equal(callsAfterRefusal, 0);
  assert.deepEqual(output.subagentModel, {
    policy: "allowed-list", requested: MODELS.openai, effective: MODELS.openai
  });
  assert.deepEqual([leadModel.calls, cheapModel.calls, defaultModel.calls], [2, 1, 0]);
  assert.equal(cheapModel.requests[0]?.agent.id, "researcher");
  assert.deepEqual(cheapModel.requests[0]?.messages.filter((message) => message.role === "user")
    .map((message) => message.content), ["How do bees share locations?"]);
});

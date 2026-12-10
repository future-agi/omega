import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./subagent-serve.ts";

test("the Studio run API dispatches the researcher and returns the HTTP policy object", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, main);
  const { record, leadModel, cheapModel, defaultModel } = result;

  assert.deepEqual(requests, []); // withReplay passes loopback through to Studio.
  assert.equal(record.status, "succeeded");
  assert.equal(record.output, "Bees share locations with a waggle dance.");
  assert.deepEqual(record.subagentModel, {
    policy: { mode: "fixed" }, requested: MODELS.openai, effective: MODELS.openai
  });
  assert.deepEqual([leadModel.calls, cheapModel.calls, defaultModel.calls], [2, 1, 0]);
  assert.equal(cheapModel.requests[0]?.agent.id, "researcher");
  assert.deepEqual(cheapModel.requests[0]?.messages.filter((message) => message.role === "user")
    .map((message) => message.content), ["How do bees share locations?"]);
});

test("the HTTP example reports a failed run instead of printing its model choice as success", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await assert.rejects(
    withReplay({ exchanges: [] }, () => main({ registerChildModel: false })),
    /Run failed: Unknown model "openai:gpt-4o-mini".*child run has no provider/
  );
  assert.equal(log.mock.callCount(), 0);
});

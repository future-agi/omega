import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./subagent-team-policy.ts";

test("one helper sets the same allowed list for SDK, HTTP, and managed input", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, main);
  const { sdk, record, managedInput, unwrapped, leadModel, cheapModel, defaultModel } = result;
  const modelId = "scripted/researcher";
  const policy = { mode: "allowed-list", modelIds: [modelId] };

  assert.deepEqual(requests, []); // withReplay passes loopback through to Studio.
  assert.equal(record.status, "succeeded");
  assert.equal(record.output, "Bees share locations with a waggle dance.");
  assert.deepEqual(sdk.subagentModel, { policy: "allowed-list", requested: modelId, effective: modelId });
  assert.deepEqual(record.subagentModel, { policy, requested: modelId, effective: modelId });
  assert.deepEqual(managedInput, {
    kind: "agent-goal", goal: "Find out how bees share locations.",
    subagentModelPolicy: policy, subagentModelId: modelId
  });
  assert.equal(unwrapped.subagentModel, undefined);
  assert.equal(unwrapped.toolResults[0]?.content, "A dance that encodes direction and distance.");
  assert.deepEqual([leadModel.calls, cheapModel.calls, defaultModel.calls], [6, 2, 1]);
  assert.equal(cheapModel.requests[0]?.agent.id, "researcher");
  assert.deepEqual(cheapModel.requests[0]?.messages.filter((message) => message.role === "user")
    .map((message) => message.content), ["How do bees share locations?"]);
});

test("the team HTTP wrapper checks run status even for a successful HTTP response", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async () => Response.json({
    status: "failed", steps: [{ status: "failed", error: "The child provider is missing." }],
    subagentModel: { policy: { mode: "allowed-list" }, effective: "scripted/researcher" }
  }));
  await assert.rejects(main(), /Run failed: The child provider is missing\./);
  assert.equal(log.mock.callCount(), 0);
});

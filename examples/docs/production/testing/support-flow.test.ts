// A workflow test swaps each agent's model for its own scripted one, then asserts the order the
// steps ran in, what each agent was sent, and the output. A failing model call ends the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { messageToText, type ModelRequest } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { main } from "./support-flow.ts";

const userText = (request: ModelRequest) =>
  request.messages.filter((m) => m.role === "user").map(messageToText).join("\n");

test("triage runs first, and the writer is sent its class", async () => {
  const triage = scriptedModel({ id: "openai:gpt-4o-mini", turns: ["billing"] }); // (1)
  const writer = scriptedModel({
    id: "anthropic:claude-sonnet-4-6",
    turns: ["Sorry for the double charge on A-100: we have refunded one of them."]
  });

  const run = await main([triage, writer]); // (2)

  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps.map((step) => step.nodeId), ["input", "triage", "reply", "final"]);
  assert.equal(userText(triage.requests[0]!), "I was charged twice for order A-100."); // (3)
  assert.equal(writer.requests[0]!.agent.id, "writer");
  assert.equal(
    userText(writer.requests[0]!),
    "A billing ticket: I was charged twice for order A-100."
  );
  assert.equal(run.output, "Sorry for the double charge on A-100: we have refunded one of them.");
  assert.equal(triage.calls + writer.calls, 2); // (4)
});

test("a failed model call fails the run, and the writer never runs", async () => {
  const triage = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [new Error("upstream returned 503")]
  });
  const writer = scriptedModel({ id: "anthropic:claude-sonnet-4-6", turns: ["Never sent."] });

  const run = await main([triage, writer]);

  assert.equal(run.status, "failed"); // (5)
  assert.deepEqual(run.steps.map((step) => [step.nodeId, step.status, step.error]), [
    ["input", "succeeded", undefined],
    ["triage", "failed", "upstream returned 503"]
  ]);
  assert.equal(writer.calls, 0);
});

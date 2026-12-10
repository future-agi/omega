// RunInput identity fields and metadata reach the tool's context and name the run's session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./identity-and-metadata.ts";

test("the tool's context carries the run's session, user, org, workspace and metadata", async () => {
  const exchanges = [callTools([{ id: "call_01", name: "who_am_i", arguments: {} }]), answer("You are user-42.", "02")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.sessionId, "chat-7");
  assert.deepEqual(result.toolResults[0]!.content, {
    sessionId: "chat-7",
    userId: "user-42",
    orgId: "acme",
    workspaceId: "emea-support",
    metadata: { channel: "web" }
  });
  const firstRequest = JSON.stringify(requests[0]!.body);
  for (const value of ["chat-7", "user-42", "acme", "emea-support", "channel"]) {
    assert.ok(!firstRequest.includes(value), `the runtime does not send ${value} to the model`);
  }
  assert.match(requests[1]!.view.toolResults[0]!.output, /emea-support/, "the model sees what the tool returns");
});

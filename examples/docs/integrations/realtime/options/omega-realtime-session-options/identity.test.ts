import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./identity.ts";

test("identity and metadata reach the turn's run; transport, dispatch, job and metadata are recorded when the session starts", async () => {
  const exchanges = [
    replyExchange("openai:gpt-4o-mini", { id: "01", toolCalls: [{ id: "call_1", name: "who_is_calling", arguments: {} }] }),
    replyExchange("openai:gpt-4o-mini", { id: "02", text: "Hello Ana." })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => JSON.parse(r.output)), [
    { userId: "caller-ana", workspaceId: "support-eu", queue: "billing", turn: 1 }
  ]);
  assert.equal(result.output.sessionId, "call-42");
  assert.deepEqual(result.started.metadata, { queue: "billing" });
  assert.equal((result.started.transport as { id: string }).id, "realtime.browser-webrtc");
  assert.deepEqual(result.started.dispatch, { id: "dispatch-9", queue: "voice" });
  assert.deepEqual(result.started.job, { id: "job-3", workerId: "worker-a", attempt: 1 });
});

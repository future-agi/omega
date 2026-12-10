// The identity group's effect: what a tool reads from its context, and which id a session gets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./identity.ts";

const id = MODELS.openai;

test("every run of the session carries its identity; call metadata is merged over the session's", async () => {
  const exchanges = [
    replyExchange(id, { id: "01", toolCalls: [{ id: "call_01", name: "who_am_i", arguments: {} }] }),
    replyExchange(id, { id: "02", text: "You are ada, in the support workspace." }),
    replyExchange(id, { id: "03", text: '{"page":"home"}' }, { userIncludes: ["Where am I?"] })
  ];
  const { result } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.seen, {
    sessionId: "desk-42",
    userId: "ada",
    orgId: "acme",
    workspaceId: "support",
    metadata: { channel: "web", page: "billing" }
  });
  assert.equal(result.runSessionId, "desk-42");
  // runJson through the session carries the same session id.
  assert.equal(result.json.run.sessionId, "desk-42");
  assert.deepEqual(result.json.value, { page: "home" });
  // With neither option, the id is generated; with both, sessionId wins.
  assert.match(result.generated, /^session_[0-9a-f-]{36}$/);
  assert.equal(result.both, "from-sessionId");
});

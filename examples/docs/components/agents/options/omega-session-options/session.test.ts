// A session applies its id, agent, user and metadata to every run, and replays no earlier turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./session.ts";

test("both runs use the session's id and agent, and the second run does not see the first", async () => {
  const exchanges = [answer("Noted.", "01"), answer("I do not know which order.", "02")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.sessionId, "chat-7");
  assert.deepEqual([result.first.sessionId, result.second.sessionId], ["chat-7", "chat-7"]);
  assert.deepEqual([result.first.agentId, result.second.agentId], ["billing", "billing"]);
  assert.deepEqual(requests.map((r) => r.view.system), ["Answer billing questions.", "Answer billing questions."]);
  assert.deepEqual(requests[1]!.view.messages, [{ role: "user", text: "Which order did I mention?" }], "no transcript is carried");
});

test("a call names another agent only as its first argument; the agentId option does not override the session's", async () => {
  const app = createOmega({
    agents: [
      agent({ id: "support", name: "Support", instructions: "Answer briefly." }),
      agent({ id: "billing", name: "Billing", instructions: "Answer billing questions." })
    ]
  });
  const chat = app.session({ id: "chat-8", agentId: "billing" });
  assert.equal((await chat.run("Hi", { agentId: "support" })).agentId, "billing");
  assert.equal((await chat.run("support", "Hi")).agentId, "support");
});

// how-to/agents/keep-a-conversation-across-harness-turns: turn 2's model request carries turn 1's user and
// assistant messages, in order, before turn 2's goal; the answer is the replayed one; and a task with no
// history sends the model only its goal. Only the model is replayed; the harness and core run for real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../../_shared/models.ts";
import { createChatAgent, main } from "./keep-a-conversation.ts";

const FIRST_ANSWER = "Nice to meet you, Ada.";

test("turn 2 sends turn 1's user and assistant messages, in order, before its own goal", async () => {
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.openai, { id: "01", text: FIRST_ANSWER }, { userIncludes: ["My name is Ada."] }),
      replyExchange(MODELS.openai, { id: "02", text: "Ada" }, { userIncludes: ["My name is Ada.", "What is my name?"] })
    ]
  }, () => main());
  const sent = requests[1]!.view.messages;
  assert.deepEqual(sent.slice(0, 2), [
    { role: "user", text: "My name is Ada." },
    { role: "assistant", text: FIRST_ANSWER }
  ]);
  const last = sent.at(-1)!;
  assert.equal(last.role, "user");
  assert.ok(last.text.includes("What is my name?"));
  assert.ok(sent.length >= 3);
  assert.equal(result.first.status, "completed");
  assert.equal(result.second.status, "completed");
  assert.equal(result.second.output, "Ada");
  assert.deepEqual(result.transcript.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
});

test("with no history, turn 2 sends the model only its goal", async () => {
  const { requests } = await withReplay({
    exchanges: [replyExchange(MODELS.openai, { id: "01", text: "I do not know your name." }, { userIncludes: ["What is my name?"] })]
  }, async () => {
    const agent = createChatAgent(createProviderFromModel("openai:gpt-4o-mini"));
    return agent.runTask({ taskId: "turn-2", sessionId: "chat-2", goal: "What is my name?" });
  });
  const sent = requests[0]!.view.messages;
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.role, "user");
  assert.ok(sent[0]!.text.includes("What is my name?"));
  assert.ok(sent.every((message) => !message.text.includes("Ada")));
});

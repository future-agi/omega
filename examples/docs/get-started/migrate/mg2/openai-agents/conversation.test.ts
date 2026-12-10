// Sessions: the second run shows the model the first question and answer, because the caller passed
// them as history; the session itself keeps no transcript.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, createProviderFromModel } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./conversation.ts";

const MODEL = "openai:gpt-4o-mini";

test("history carries the first turn into the second request", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange(MODEL, { id: "01", text: "San Francisco." }),
    replyExchange(MODEL, { id: "02", text: "California." }, {
      userIncludes: ["What city is the Golden Gate Bridge in?", "What state is it in?"]
    })
  ];
  const { result: history, requests } = await withReplay({ exchanges }, main);

  assert.equal(requests[1]!.view.system, "Reply very concisely.");
  assert.deepEqual(requests[1]!.view.messages.map((message) => [message.role, message.text]), [
    ["user", "What city is the Golden Gate Bridge in?"],
    ["assistant", "San Francisco."],
    ["user", "What state is it in?"]
  ]);
  assert.equal(history.length, 4);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["What city is the Golden Gate Bridge in? -> San Francisco."],
    ["What state is it in? -> California."]
  ]);
});

test("without history, a session run shows the model only the new question", async () => {
  const exchanges = [
    replyExchange(MODEL, { id: "01", text: "San Francisco." }),
    replyExchange(MODEL, { id: "02", text: "Which bridge?" })
  ];
  const { requests } = await withReplay({ exchanges }, async () => {
    const app = createOmega({
      providers: [createProviderFromModel(MODEL)],
      agents: [agent({ name: "Assistant", instructions: "Reply very concisely.", model: MODEL, tools: [] })]
    });
    const session = app.session({ id: "conversation-123" });
    await session.run("What city is the Golden Gate Bridge in?");
    return session.run("What state is it in?");
  });
  const users = requests[1]!.view.messages.filter((message) => message.role === "user");
  assert.deepEqual(users.map((message) => message.text), ["What state is it in?"]);
});

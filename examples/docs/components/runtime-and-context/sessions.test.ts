// app.session: both runs share the session id, and the second request carries no earlier turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./sessions.ts";
import { RECORDED, main as noKey } from "./sessions-no-key.ts";

test("a session keeps the id and identity, not the transcript", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual([result.first.sessionId, result.second.sessionId], ["chat-1", "chat-1"]);
  assert.deepEqual(requests[1]!.view.messages.map((m) => [m.role, m.text]), [["user", "What is my name?"]]);
});

test("the no-key runner prints the session ids and the second answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "sessions: chat-1, chat-1",
    "second answer: I don't know your name yet."
  ]);
});

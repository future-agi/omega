// Thread 1 carries its first turn into its second request; thread 2 starts empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { FIRST_ANSWER, OTHER_THREAD_ANSWER, SECOND_ANSWER, THREADS } from "./replies.ts";
import { main as output } from "./thread-output.ts";
import { main } from "./thread.ts";

test("each thread sees only its own earlier turns", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: THREADS }, main);
  assert.deepEqual(result.answers, [FIRST_ANSWER, SECOND_ANSWER, OTHER_THREAD_ANSWER]);
  const users = requests.map((request) => request.view.messages.filter((m) => m.role === "user").map((m) => m.text));
  assert.deepEqual(users, [["Hi! My name is Bob."], ["Hi! My name is Bob.", "What's my name?"], ["What's my name?"]]);
  assert.deepEqual(requests[1]!.view.messages.map((m) => m.role), ["user", "assistant", "user"]);
  assert.equal(result.threads.get("1")!.length, 4);
  assert.equal(result.threads.get("2")!.length, 2);
});

test("the output script prints the three answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[FIRST_ANSWER], [SECOND_ANSWER], [OTHER_THREAD_ANSWER]]);
});

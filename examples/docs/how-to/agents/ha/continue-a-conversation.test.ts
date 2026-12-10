// how-to/agents/continue-a-conversation: the saved transcript carries the first turn to a request made
// by a new app; without it the model sees only the new message; the conversation id is checked
// before it becomes a file name; and both variations carry the conversation.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { FIRST_ANSWER, RECORDED, SECOND_ANSWER, main as check } from "./continue-a-conversation-check.ts";
import { createChatApp, createRecallingApp, loadHistory, reply, replyAsJson } from "./continue-a-conversation.ts";

async function tempDir(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-ha-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("check that it works: the second request, from a new app, carries the first turn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const outcome = await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `first answer: ${FIRST_ANSWER}`,
    `second answer: ${SECOND_ANSWER}`,
    "the second request sent:",
    "  user: My order number is A-1042.",
    `  assistant: ${FIRST_ANSWER}`,
    "  user: Which order did I mention?",
    "c-42.json holds 4 messages"
  ]);
  assert.equal(outcome.second.sessionId, "c-42");
  // The first request sent only its own question; the system prompt is the agent's instructions both times.
  assert.equal(outcome.requests[0]!.view.messages.length, 1);
  assert.deepEqual(outcome.requests.map((r) => r.view.system), ["Answer in one sentence.", "Answer in one sentence."]);
});

test("step 3: without the saved transcript the model sees only the new message", async (t) => {
  const dir = await tempDir(t);
  const { requests } = await withReplay({ exchanges: [RECORDED[0]!, replyExchange(MODELS.openai, { id: "02", text: "Which order do you mean?" })] }, async () => {
    await reply(createChatApp(), dir, "c-42", "My order number is A-1042.");
    return createChatApp().session({ id: "c-42" }).run("Which order did I mention?"); // no history
  });
  assert.deepEqual(requests[1]!.view.messages, [{ role: "user", text: "Which order did I mention?" }]);
});

test("step 3: a conversation id that is not a plain name is refused before any request", async (t) => {
  const dir = await tempDir(t);
  const { result, requests } = await withReplay({ exchanges: [] }, () =>
    reply(createChatApp(), dir, "../../etc/passwd", "Hello").then(() => null, (error: unknown) => error)
  );
  assert.match((result as Error).message, /^Bad conversation id/);
  assert.equal(requests.length, 0);
});

test("step 2: a new conversation starts empty, and a damaged file is an error, not an empty history", async (t) => {
  const dir = await tempDir(t);
  assert.deepEqual(await loadHistory(join(dir, "new.json")), []);
  await writeFile(join(dir, "broken.json"), "{not json");
  await assert.rejects(loadHistory(join(dir, "broken.json")), SyntaxError);
});

test("variation: runJson in the same conversation returns the value and the transcript", async () => {
  const exchanges = [
    replyExchange(MODELS.openai, { id: "01", text: FIRST_ANSWER }),
    replyExchange(MODELS.openai, { id: "02", text: '{"orderId":"A-1042"}' }, { userIncludes: ["A-1042", "Which order"] })
  ];
  const { result, requests } = await withReplay({ exchanges }, async () => {
    const app = createChatApp();
    const first = await app.session({ id: "c-42" }).run("My order number is A-1042.");
    const history = first.messages.filter((message) => message.role !== "system");
    return replyAsJson(app, history, "Which order did I mention?");
  });
  assert.deepEqual(result.value, { orderId: "A-1042" });
  assert.deepEqual(result.history.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(requests[1]!.view.messages.length, 3);
});

test("variation: session memory recalls the first turn into the system prompt of a new app", async (t) => {
  const dir = await tempDir(t);
  const memoryFile = join(dir, "memory.json");
  const exchanges = [
    replyExchange(MODELS.openai, { id: "01", text: FIRST_ANSWER }),
    replyExchange(MODELS.openai, { id: "02", text: SECOND_ANSWER })
  ];
  const { requests } = await withReplay({ exchanges }, async () => {
    await createRecallingApp(memoryFile).session({ id: "c-42" }).run("My order number is A-1042.");
    return createRecallingApp(memoryFile).session({ id: "c-42" }).run("Which order did I mention?");
  });
  assert.deepEqual(requests[1]!.view.messages, [{ role: "user", text: "Which order did I mention?" }]);
  assert.match(requests[1]!.view.system, /Memory context/);
  assert.match(requests[1]!.view.system, /A-1042/);
});

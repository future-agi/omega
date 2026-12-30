// The Challenges of "Build a web chat app": each solution runs against the finished server on a
// loopback port, with recorded OpenAI replies, and each test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel } from "@future-agi/omega-core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { cancelled, createApprovals } from "../04-ask-before-acting.ts";
import { createChatServer } from "../06-ship-it.ts";
import { chat, customer, serving, withDatabase } from "../checkpoint.ts";
import { cancelCall, CANCEL, CANCELLED, STEP4 } from "../replies.ts";
import { refuseLargeCancels } from "./01-policy-first.ts";
import { forgetRoute, openForgettingThreads } from "./02-forget-a-thread.ts";
import { createAppServer } from "../server.ts";

const provider = () => createProviderFromModel(MODELS.openai);

test("challenge 1: a cancel over $100 is refused before the page is asked; a smaller one still asks", async () => {
  cancelled.length = 0;
  await withDatabase(async (file) => {
    const threads = openForgettingThreads(file);
    const byPhone = "I can't cancel order A-1043 here: orders over $100 are cancelled by phone.";
    const { result } = await withReplay({
      exchanges: [
        cancelCall("p1", "A-1043"),
        replyExchange(MODELS.openai, { id: "p2", text: byPhone }, {
          toolResultIncludes: ["Orders over $100 are cancelled by phone, not in the chat."]
        }),
        ...STEP4.slice(0, 2)
      ]
    }, () => serving(createChatServer(provider(), threads, refuseLargeCancels(createApprovals())), async (base) => ({
      large: await chat(base, { message: "Cancel order A-1043." }, customer),
      small: await chat(base, { message: CANCEL }, customer)
    })));
    assert.ok(!result.large.some(([event]) => event === "approval"), "the page was never asked");
    assert.deepEqual(result.large.at(-1)![1], { threadId: (result.large[0]![1] as { id: string }).id, content: byPhone });
    assert.ok(result.small.some(([event]) => event === "approval"), "the person still decides the rest");
    assert.equal((result.small.at(-1)![1] as { content: string }).content, CANCELLED);
    assert.deepEqual(cancelled, ["A-1042 store_credit"]);
    threads.close();
  });
});

test("challenge 2: DELETE /threads/:id erases the conversation; a second delete finds nothing", async () => {
  await withDatabase(async (file) => {
    const threads = openForgettingThreads(file);
    threads.save("thread-9", [{ role: "user", content: "Where is my order A-1042?" }]);
    const server = createAppServer({ "DELETE /threads/:id": forgetRoute(threads) });
    const statuses = await serving(server, async (base) => [
      (await fetch(`${base}/threads/thread-9`, { method: "DELETE" })).status,
      (await fetch(`${base}/threads/thread-9`, { method: "DELETE" })).status
    ]);
    assert.deepEqual(statuses, [204, 404]);
    assert.deepEqual(threads.load("thread-9"), []);
    threads.close();
  });
});

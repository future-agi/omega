// The Telegram adapter's real code against a stand-in for the Bot API (platform-fake.ts), and the
// agent's model calls against recorded OpenAI replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TELEGRAM_PLATFORM,
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createTelegramAdapter,
  decodeTelegramUpdate,
  pollTelegramOnce,
  verifyTelegramSecretToken
} from "@omega/gateway";
import { MODELS } from "../../_shared/models.ts";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { createPlatformFetch, eventually, withPlatformApis, type PlatformCall } from "./platform-fake.ts";
import { main as output, RECORDED } from "./telegram-output.ts";
import { main as poll } from "./telegram-poller.ts";
import { createStreamingBrain } from "./telegram-streaming.ts";
import { createTelegramWebhook, main } from "./telegram.ts";

test("the webhook answers 202, shows typing, then replies to the user's message", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, calls } = await output();
  assert.deepEqual(result, { status: 202, body: { ok: true, status: "accepted" } });
  assert.deepEqual(calls.map((c) => c.api), ["sendChatAction", "sendMessage"]);
  assert.deepEqual(calls[1]!.body, { chat_id: "42", text: "Yes: order 88 left the warehouse this morning.", reply_parameters: { message_id: 17 } });
  assert.equal(calls[1]!.url, "https://api.telegram.org/bot<token>/sendMessage");
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    'webhook answered 202 {"ok":true,"status":"accepted"}',
    'Bot API sendChatAction {"chat_id":"42","action":"typing"}',
    'Bot API sendMessage {"chat_id":"42","text":"Yes: order 88 left the warehouse this morning.","reply_parameters":{"message_id":17}}'
  ]);
});

test("a request without the secret token header gets 401 and nothing reaches Telegram or the model", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: { result, calls } } = await withReplay({ exchanges: [] }, () => withPlatformApis(async () => {
    const registry = createTelegramWebhook("123456:demo-token", "s3cret");
    return registry.handle({ platform: TELEGRAM_PLATFORM, rawBody: '{"update_id":1}', header: () => undefined });
  }));
  assert.equal(result.status, 401);
  assert.equal(calls.length, 0);
});

test("main() exports the example itself", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, () => withPlatformApis(() => main("123456:demo-token")));
  assert.equal(result.result.status, 202);
});

test("a streaming brain sends the first delta, edits it as the text grows, and edits in the answer", async () => {
  const answer = "Order 88 left the warehouse this morning.";
  const { result: { calls } } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { id: "01", text: answer }, { stream: true })] }, () =>
    withPlatformApis(async () => {
      const runner = createGatewayRunner({ brain: createStreamingBrain(), authorize: () => true });
      const registry = createGatewayWebhookRegistry({ runner });
      registry.register({
        platform: TELEGRAM_PLATFORM, secret: "s", verify: verifyTelegramSecretToken, decode: decodeTelegramUpdate,
        adapter: createTelegramAdapter({ botToken: "123456:demo-token" })
      });
      const update = { update_id: 1, message: { message_id: 5, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Where is order 88?" } };
      const answered = await registry.handle({ platform: TELEGRAM_PLATFORM, rawBody: JSON.stringify(update), header: () => "s" });
      await registry.settled(); // the default answers 202 at once; wait for the turn and its edits
      return answered;
    })
  );
  const sends = calls.filter((c) => c.api === "sendMessage");
  const edits = calls.filter((c) => c.api === "editMessageText");
  assert.equal(sends.length, 1, "one message, edited in place");
  assert.ok(answer.startsWith(String(sends[0]!.body.text)) && String(sends[0]!.body.text).length < answer.length, "the first send is a partial answer");
  assert.ok(edits.length >= 1);
  assert.equal(edits.at(-1)!.body.text, answer, "the final edit carries the whole answer");
  assert.equal(edits.at(-1)!.body.message_id, 101, "every edit targets the message the first send created");
});

test("the poller answers the queued update through the same delivery path, then stops", async () => {
  const update = { update_id: 700, message: { message_id: 3, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Is order 88 shipped?" } };
  let calls: readonly PlatformCall[] = [];
  await withReplay({ exchanges: RECORDED }, async () => {
    const previous = globalThis.fetch;
    const fake = createPlatformFetch(previous, { telegramUpdates: [update] });
    globalThis.fetch = markTestFetch(fake.fetch);
    try {
      await poll("123456:demo-token");
      await eventually(() => fake.calls.some((c) => c.api === "sendMessage"));
    } finally {
      globalThis.fetch = previous;
    }
    calls = fake.calls;
  });
  assert.equal(calls[0]!.api, "getMe");
  assert.ok(calls[1]!.url.includes("getUpdates?offset=0&timeout=30"));
  const sent = calls.find((c) => c.api === "sendMessage")!;
  assert.deepEqual(sent.body, { chat_id: "42", text: "Yes: order 88 left the warehouse this morning.", reply_parameters: { message_id: 3 } });
});

test("pollTelegramOnce dispatches each text message and returns the next offset", async () => {
  const updates = [
    { update_id: 700, message: { message_id: 3, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "hi" } },
    { update_id: 701, message: { message_id: 4, chat: { id: 42, type: "private" } } }
  ];
  const fake = createPlatformFetch(globalThis.fetch, { telegramUpdates: updates });
  const seen: string[] = [];
  const next = await pollTelegramOnce({ fetch: fake.fetch, botToken: "t", offset: 0, timeoutSec: 5 }, async (event) => { seen.push(event.text); });
  assert.equal(next, 702);
  assert.deepEqual(seen, ["hi"], "an update with no text is skipped");
  const conflicted = createPlatformFetch(globalThis.fetch, { telegramConflicts: 1 });
  await assert.rejects(pollTelegramOnce({ fetch: conflicted.fetch, botToken: "t", offset: 0, timeoutSec: 5 }, async () => {}), /telegram getUpdates failed \(409\)/);
});

test("a rejected token makes start() resolve false before any poll", async () => {
  const { result, calls } = await withPlatformApis(() => poll("bad-token").then(() => "started", (e: Error) => e.message), { telegramRejectToken: true });
  assert.equal(result, "Telegram refused the bot token");
  assert.deepEqual(calls.map((c) => c.api), ["getMe"]);
});

/** A Bot API stand-in that honours `offset`, as Telegram does: an update comes back until an offset passes it. */
function botApiWithOffsets(updates: readonly { update_id: number }[]) {
  const calls: { api: string; offset?: number; chatId?: unknown }[] = [];
  const apiFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const api = url.pathname.split("/").at(-1) ?? "";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { chat_id?: unknown }) : {};
    if (api === "getUpdates") {
      const offset = Number(url.searchParams.get("offset"));
      calls.push({ api, offset });
      const pending = updates.filter((update) => update.update_id >= offset);
      if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json({ ok: true, result: pending });
    }
    calls.push({ api, chatId: body.chat_id });
    return Response.json({ ok: true, result: api === "getMe" ? { id: 1 } : { message_id: 1 } });
  }) as typeof globalThis.fetch;
  return { fetch: apiFetch, calls };
}

/** Records the wait, then yields to the timer queue, as a real sleep does, so the test can observe the loop. */
const backoff = (waits: number[], ms: number) => {
  waits.push(ms);
  return new Promise<void>((resolve) => setTimeout(resolve, 1));
};

const textUpdate = (updateId: number, userId: number, text: string) => ({
  update_id: updateId,
  message: { message_id: updateId, from: { id: userId }, chat: { id: userId, type: "private" }, text }
});

test("poller: when authorize throws, that sender is not answered, the drop is reported, and the next update is answered", async () => {
  const { createTelegramPoller } = await import("@omega/gateway");
  const api = botApiWithOffsets([textUpdate(10, 7, "hello"), textUpdate(11, 42, "Is order 88 shipped?")]);
  const waits: number[] = [];
  const dropped: string[] = [];
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ text }) => `You said: ${text}` },
    authorize: (source) => {
      if (source.userId === "7") throw new Error("user directory unavailable");
      return true;
    }
  });
  const poller = createTelegramPoller({
    botToken: "t", runner, fetch: api.fetch, sleep: (ms) => backoff(waits, ms),
    onDispatchError: (event, error) => dropped.push(`${event.source.userId}: ${(error as Error).message}`)
  });
  await poller.start();
  await eventually(() => api.calls.some((c) => c.api === "sendMessage"));
  poller.stop();
  assert.deepEqual(api.calls.filter((c) => c.api === "sendMessage").map((c) => c.chatId), ["42"]);
  assert.deepEqual(dropped, ["7: user directory unavailable"], "the drop is reported, never silent");
  assert.deepEqual(waits, [], "a message that fails is not a failed poll");
  assert.deepEqual(api.calls.filter((c) => c.api === "getUpdates").slice(0, 2).map((c) => c.offset), [0, 12]);
});

test("poller: when sessionKey throws, that update is dropped and reported, and later updates are still answered", async () => {
  const { createTelegramPoller } = await import("@omega/gateway");
  const api = botApiWithOffsets([textUpdate(10, 7, "hello"), textUpdate(11, 42, "Is order 88 shipped?")]);
  const dropped: number[] = [];
  const runner = createGatewayRunner({
    brain: { runTurn: async ({ text }) => `You said: ${text}` },
    authorize: () => true,
    sessionKey: (event) => {
      if (event.source.userId === "7") throw new Error("no ticket for this chat");
      return `telegram:${event.source.chatId}`;
    }
  });
  const poller = createTelegramPoller({
    botToken: "t", runner, fetch: api.fetch, sleep: (ms) => backoff([], ms),
    onDispatchError: (event) => dropped.push(Number(event.source.userId))
  });
  await poller.start();
  await eventually(() => api.calls.some((c) => c.api === "sendMessage"));
  poller.stop();
  assert.deepEqual(api.calls.filter((c) => c.api === "sendMessage").map((c) => c.chatId), ["42"]);
  assert.deepEqual(dropped, [7]);
  assert.ok(api.calls.filter((c) => c.api === "getUpdates").some((c) => c.offset === 12), "the offset moves past the dropped update");
});

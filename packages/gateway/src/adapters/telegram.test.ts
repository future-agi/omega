import { describe, expect, it } from "vitest";
import {
  buildSendMessageRequest,
  createTelegramAdapter,
  createTelegramPoller,
  decodeTelegramUpdate,
  parseTelegramUpdate,
  pollTelegramOnce,
  TELEGRAM_SECRET_TOKEN_HEADER,
  verifyTelegramSecretToken,
  type TelegramUpdate
} from "./telegram.js";
import { createGatewayRunner } from "../runner.js";
import { createGatewayWebhookRegistry, type HeaderAccessor } from "../webhook-registry.js";
import type { GatewayBrain, MessageEvent } from "../types.js";

const BOT = "123:ABC";
const SECRET = "tg-webhook-secret-token";

function headers(map: Record<string, string>): HeaderAccessor {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower.get(name.toLowerCase());
}

function dmUpdate(text: string, id = 10, chatId = 555): TelegramUpdate {
  return { update_id: id, message: { message_id: id * 100, from: { id: 777, username: "ada" }, chat: { id: chatId, type: "private" }, text } };
}

/** A fetch fake that records calls and returns canned Bot API JSON per URL substring. */
function fakeFetch(routes: Array<{ match: string; json: unknown }>, calls: Array<{ url: string; init?: RequestInit }> = []) {
  return (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), ...(init ? { init } : {}) });
    const hit = routes.find((r) => String(url).includes(r.match));
    return { json: async () => hit?.json ?? { ok: true } };
  }) as unknown as typeof fetch;
}

const echoBrain: GatewayBrain = { async runTurn({ text }) { return `you said: ${text}`; } };

describe("parseTelegramUpdate / decodeTelegramUpdate", () => {
  it("maps a private text message to a DM MessageEvent", () => {
    const e = parseTelegramUpdate(dmUpdate("hello"))!;
    expect(e.source).toMatchObject({ platform: "telegram", chatId: "555", userId: "777", chatType: "dm", userName: "ada" });
    expect(e.text).toBe("hello");
    expect(e.messageId).toBe("1000");
  });

  it("classifies group and channel chat types, and ignores non-text/non-message updates", () => {
    expect(parseTelegramUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 1, type: "supergroup" }, text: "x" } })!.source.chatType).toBe("group");
    expect(parseTelegramUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 1, type: "channel" }, text: "x" } })!.source.chatType).toBe("channel");
    expect(parseTelegramUpdate({ update_id: 1 })).toBeUndefined();
    expect(parseTelegramUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 1, type: "private" } } })).toBeUndefined();
  });

  it("decodeTelegramUpdate parses a raw body and throws on a bodiless update", () => {
    expect(decodeTelegramUpdate(JSON.stringify(dmUpdate("hi")))!.text).toBe("hi");
    expect(() => decodeTelegramUpdate(JSON.stringify({ no: "update_id" }))).toThrow();
  });
});

describe("verifyTelegramSecretToken", () => {
  it("accepts the matching secret-token header and rejects a wrong/absent one (constant-time)", () => {
    expect(verifyTelegramSecretToken(SECRET, "", headers({ [TELEGRAM_SECRET_TOKEN_HEADER]: SECRET }))).toBe(true);
    expect(verifyTelegramSecretToken(SECRET, "", headers({ [TELEGRAM_SECRET_TOKEN_HEADER]: "wrong" }))).toBe(false);
    expect(verifyTelegramSecretToken(SECRET, "", headers({}))).toBe(false);
  });
});

describe("createTelegramAdapter.send", () => {
  it("POSTs sendMessage with chat_id + text and returns the message id", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createTelegramAdapter({ botToken: BOT, fetch: fakeFetch([{ match: "sendMessage", json: { ok: true, result: { message_id: 42 } } }], calls) });
    const r = await adapter.send("555", "hi there", "1000");
    expect(r).toMatchObject({ success: true, messageId: "42" });
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${BOT}/sendMessage`);
    const body = JSON.parse(String(calls[0]!.init!.body));
    expect(body).toMatchObject({ chat_id: "555", text: "hi there", reply_parameters: { message_id: 1000 } });
  });

  it("buildSendMessageRequest omits reply_parameters when replyTo is not numeric", () => {
    expect(buildSendMessageRequest(BOT, "1", "hi").body).toEqual({ chat_id: "1", text: "hi" });
  });

  it("edit() calls editMessageText and typing() calls sendChatAction", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const adapter = createTelegramAdapter({ botToken: BOT, fetch: fakeFetch([{ match: "editMessageText", json: { ok: true } }, { match: "sendChatAction", json: { ok: true } }], calls) });

    const edited = await adapter.edit!("555", "100", "updated text");
    expect(edited.success).toBe(true);
    const editCall = calls.find((c) => c.url.includes("editMessageText"))!;
    expect(JSON.parse(String(editCall.init!.body))).toMatchObject({ chat_id: "555", message_id: 100, text: "updated text" });

    await adapter.typing!("555");
    const typingCall = calls.find((c) => c.url.includes("sendChatAction"))!;
    expect(JSON.parse(String(typingCall.init!.body))).toMatchObject({ chat_id: "555", action: "typing" });
  });

  it("edit() treats a 'message is not modified' response as a benign success", async () => {
    const adapter = createTelegramAdapter({ botToken: BOT, fetch: fakeFetch([{ match: "editMessageText", json: { ok: false, description: "Bad Request: message is not modified" } }]) });
    expect((await adapter.edit!("1", "2", "same")).success).toBe(true);
  });
});

describe("webhook ingress for telegram (secret-token verify + async delivery)", () => {
  it("verifies the secret token, runs the turn, and delivers the reply via sendMessage (202)", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const runner = createGatewayRunner({ brain: echoBrain, authorize: () => true });
    const adapter = createTelegramAdapter({ botToken: BOT, fetch: fakeFetch([{ match: "sendMessage", json: { ok: true, result: { message_id: 9 } } }], calls) });
    const reg = createGatewayWebhookRegistry({ runner });
    reg.register({ platform: "telegram", secret: SECRET, decode: decodeTelegramUpdate, adapter, verify: verifyTelegramSecretToken, ackFirst: false });

    const body = JSON.stringify(dmUpdate("ping"));
    const ok = await reg.handle({ platform: "telegram", rawBody: body, header: headers({ [TELEGRAM_SECRET_TOKEN_HEADER]: SECRET }) });
    expect(ok.status).toBe(202);
    expect(calls.some((c) => c.url.includes("sendMessage"))).toBe(true);

    const bad = await reg.handle({ platform: "telegram", rawBody: body, header: headers({ [TELEGRAM_SECRET_TOKEN_HEADER]: "nope" }) });
    expect(bad.status).toBe(401);
  });
});

describe("long-poll ingress (dev, no public URL)", () => {
  it("pollTelegramOnce advances the offset and dispatches each parsed message", async () => {
    const seen: MessageEvent[] = [];
    const fetch = fakeFetch([{ match: "getUpdates", json: { ok: true, result: [dmUpdate("a", 5), dmUpdate("b", 6)] } }]);
    const next = await pollTelegramOnce({ fetch, botToken: BOT, offset: 0, timeoutSec: 0 }, async (e) => { seen.push(e); });
    expect(next).toBe(7); // max(update_id)+1
    expect(seen.map((e) => e.text)).toEqual(["a", "b"]);
  });

  it("createTelegramPoller drives the runner and sends the reply, then stops", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const ref: { poller?: TelegramPoller } = {};
    let getUpdatesCalls = 0;
    // getMe ok; the FIRST getUpdates serves one message, the SECOND stops the loop and serves none — so the
    // loop terminates deterministically (no infinite spin against an instant fake). sendMessage acks ok.
    const fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), ...(init ? { init } : {}) });
      const u = String(url);
      if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
      if (u.includes("getUpdates")) {
        getUpdatesCalls += 1;
        if (getUpdatesCalls === 1) { return { json: async () => ({ ok: true, result: [dmUpdate("hi", 3)] }) }; }
        ref.poller?.stop();
        return { json: async () => ({ ok: true, result: [] }) };
      }
      return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }) as unknown as typeof fetch;

    const runner = createGatewayRunner({ brain: echoBrain, authorize: () => true });
    const poller = createTelegramPoller({ botToken: BOT, runner, fetch, timeoutSec: 0 });
    ref.poller = poller;
    expect(await poller.start()).toBe(true);
    // Let the (now self-terminating) loop drain.
    await new Promise((r) => setTimeout(r, 15));
    poller.stop();
    const sendCall = calls.find((c) => c.url.includes("sendMessage"));
    expect(sendCall).toBeDefined();
    expect(JSON.parse(String(sendCall!.init!.body))).toMatchObject({ chat_id: "555", text: "you said: hi" });
  });

  it("backs off errorBackoffMs when getUpdates answers ok:false (409 Conflict) instead of hot-looping", async () => {
    let polls = 0;
    const sleeps: number[] = [];
    const conflictFetch = (async (url: string) => {
      if (String(url).includes("getMe")) { return { json: async () => ({ ok: true, result: {} }) }; }
      polls += 1;
      await new Promise((r) => setImmediate(r)); // real network I/O yields to the event loop
      return { json: async () => ({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" }) };
    }) as unknown as typeof fetch;

    // One cycle surfaces the ok:false answer as an error (the loop's backoff trigger).
    await expect(pollTelegramOnce({ fetch: conflictFetch, botToken: BOT, offset: 0, timeoutSec: 0 }, async () => {})).rejects.toThrow(/409|Conflict/);
    polls = 0;

    const backoffMs = 50;
    const runner = createGatewayRunner({ brain: echoBrain, authorize: () => true });
    const poller = createTelegramPoller({
      botToken: BOT, runner, fetch: conflictFetch, timeoutSec: 0, errorBackoffMs: backoffMs,
      sleep: async (ms) => { sleeps.push(ms); await new Promise((r) => setTimeout(r, ms)); }
    });
    try {
      expect(await poller.start()).toBe(true);
      await new Promise((r) => setTimeout(r, 250));
    } finally {
      poller.stop();
    }
    expect(polls).toBeLessThanOrEqual(Math.ceil(250 / backoffMs) + 1);
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    expect(sleeps.every((ms) => ms === backoffMs)).toBe(true);
  });

  it("returns false from start() on a bad token (getMe not ok)", async () => {
    const runner = createGatewayRunner({ brain: echoBrain, authorize: () => true });
    const poller = createTelegramPoller({ botToken: "bad", runner, fetch: fakeFetch([{ match: "getMe", json: { ok: false } }]) });
    expect(await poller.start()).toBe(false);
  });
});

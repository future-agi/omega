import { describe, expect, it, vi } from "vitest";
import { buildSessionKey } from "./session-key.js";
import { hmacSha256Hex, signHmacHeader, verifyHmacSignature } from "./signature.js";
import { createGatewayRunner, ERROR_REPLY } from "./runner.js";
import { createGatewayWebhookRegistry, GATEWAY_SIGNATURE_HEADER, type HeaderAccessor } from "./webhook-registry.js";
import { decodeEchoBody, ECHO_PLATFORM } from "./adapters/echo.js";
import { createTelegramAdapter, decodeTelegramUpdate, TELEGRAM_SECRET_TOKEN_HEADER, verifyTelegramSecretToken } from "./adapters/telegram.js";
import type { GatewayBrain, MessageEvent, MessageSource, PlatformAdapter, SendResult } from "./types.js";

const SECRET = "s3cr3t-gateway-key";

/** A header accessor from a plain map (case-insensitive), for driving the registry off-wire. */
function headers(map: Record<string, string>): HeaderAccessor {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower.get(name.toLowerCase());
}

/** A fake brain that echoes back the text + the session key it was driven with (proves session routing). */
function echoBrain(): GatewayBrain {
  return { async runTurn({ text, sessionKey }) { return `reply(${sessionKey}): ${text}`; } };
}

function dm(chatId: string, text: string, messageId?: string): MessageEvent {
  return { source: { platform: ECHO_PLATFORM, chatId, userId: chatId, chatType: "dm" }, text, ...(messageId ? { messageId } : {}) };
}

describe("buildSessionKey", () => {
  it("gives a DM one private conversation per chat (no user segment)", () => {
    const source: MessageSource = { platform: "telegram", chatId: "111", userId: "u1", chatType: "dm" };
    expect(buildSessionKey(source)).toBe("telegram:dm:111");
  });

  it("isolates each USER within a group/channel so contexts never leak", () => {
    const base = { platform: "slack", chatId: "C9", chatType: "group" as const };
    expect(buildSessionKey({ ...base, userId: "alice" })).toBe("slack:group:C9:u:alice");
    expect(buildSessionKey({ ...base, userId: "bob" })).toBe("slack:group:C9:u:bob");
    expect(buildSessionKey({ ...base, userId: "alice" })).not.toBe(buildSessionKey({ ...base, userId: "bob" }));
  });

  it("subdivides by thread and neutralizes embedded colons", () => {
    expect(buildSessionKey({ platform: "x", chatId: "a:b", userId: "u", chatType: "dm", threadId: "t:1" }))
      .toBe("x:dm:a%3Ab:t:t%3A1");
  });
});

describe("verifyHmacSignature", () => {
  const body = JSON.stringify({ chatId: "c1", text: "hi" });

  it("accepts a correct sha256=<hex> header and a bare hex header", () => {
    expect(verifyHmacSignature(SECRET, body, signHmacHeader(SECRET, body))).toBe(true);
    expect(verifyHmacSignature(SECRET, body, hmacSha256Hex(SECRET, body))).toBe(true);
  });

  it("rejects a wrong secret, a tampered body, a missing header, and an empty secret (fail-closed)", () => {
    expect(verifyHmacSignature("wrong", body, signHmacHeader(SECRET, body))).toBe(false);
    expect(verifyHmacSignature(SECRET, body + "x", signHmacHeader(SECRET, body))).toBe(false);
    expect(verifyHmacSignature(SECRET, body, undefined)).toBe(false);
    expect(verifyHmacSignature("", body, signHmacHeader(SECRET, body))).toBe(false);
  });
});

describe("decodeEchoBody", () => {
  it("decodes a valid body and defaults userId to chatId", () => {
    const e = decodeEchoBody(JSON.stringify({ chatId: "c1", text: "ping", messageId: "m1" }));
    expect(e.source).toMatchObject({ platform: "echo", chatId: "c1", userId: "c1", chatType: "dm" });
    expect(e.text).toBe("ping");
    expect(e.messageId).toBe("m1");
  });

  it("throws on malformed JSON or missing required fields (→ registry 400)", () => {
    expect(() => decodeEchoBody("{not json")).toThrow();
    expect(() => decodeEchoBody(JSON.stringify({ text: "no chat" }))).toThrow();
    expect(() => decodeEchoBody(JSON.stringify({ chatId: "c1" }))).toThrow();
  });
});

describe("createGatewayRunner", () => {
  it("DENIES by default (no allowlist)", async () => {
    const runner = createGatewayRunner({ brain: echoBrain() });
    expect((await runner.handle(dm("c1", "hi"))).status).toBe("denied");
  });

  it("runs a turn when authorized and returns the session-keyed reply", async () => {
    const runner = createGatewayRunner({ brain: echoBrain(), authorize: () => true });
    const r = await runner.handle(dm("c1", "hello"));
    expect(r.status).toBe("ok");
    expect(r.sessionKey).toBe("echo:dm:c1");
    expect(r.reply).toBe("reply(echo:dm:c1): hello");
  });

  it("dedupes a repeated provider messageId", async () => {
    const runner = createGatewayRunner({ brain: echoBrain(), authorize: () => true });
    expect((await runner.handle(dm("c1", "hi", "m1"))).status).toBe("ok");
    expect((await runner.handle(dm("c1", "hi", "m1"))).status).toBe("duplicate");
  });

  it("scopes dedupe per chat: the same provider messageId in another chat is a new message", async () => {
    // Telegram/Slack message ids are only unique within a chat; chat 222's message 12 is not chat 111's.
    let turns = 0;
    const brain: GatewayBrain = { async runTurn({ text }) { turns += 1; return text; } };
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const inChat = (chatId: string): MessageEvent => ({
      source: { platform: "telegram", chatId, userId: `u${chatId}`, chatType: "dm" },
      text: "hi",
      messageId: "12"
    });
    expect((await runner.handle(inChat("111"))).status).toBe("ok");
    expect((await runner.handle(inChat("222"))).status).toBe("ok");
    expect(turns).toBe(2);
    // A redelivery into the SAME chat is still a duplicate.
    expect((await runner.handle(inChat("222"))).status).toBe("duplicate");
    expect(turns).toBe(2);
  });

  it("a denied stranger cannot suppress another chat's message by reusing its messageId", async () => {
    let turns = 0;
    const brain: GatewayBrain = { async runTurn({ text }) { turns += 1; return text; } };
    const runner = createGatewayRunner({ brain, authorize: (source) => source.chatId === "operator" });
    const stranger: MessageEvent = { source: { platform: "telegram", chatId: "stranger", userId: "s", chatType: "dm" }, text: "x", messageId: "7" };
    const operator: MessageEvent = { source: { platform: "telegram", chatId: "operator", userId: "o", chatType: "dm" }, text: "y", messageId: "7" };
    expect((await runner.handle(stranger)).status).toBe("denied");
    expect((await runner.handle(operator)).status).toBe("ok");
    expect(turns).toBe(1);
  });

  it("passes the resolved account to the brain", async () => {
    const seen: string[] = [];
    const brain: GatewayBrain = { async runTurn({ accountId }) { seen.push(accountId ?? "none"); return "ok"; } };
    const runner = createGatewayRunner({ brain, authorize: () => true, resolveAccount: () => "acct-42" });
    await runner.handle(dm("c1", "hi"));
    expect(seen).toEqual(["acct-42"]);
  });

  it("turns a thrown turn into an error reply, never leaking the failure", async () => {
    const brain: GatewayBrain = { async runTurn() { throw new Error("boom"); } };
    const onEvent = vi.fn();
    const runner = createGatewayRunner({ brain, authorize: () => true, onEvent });
    const r = await runner.handle(dm("c1", "hi"));
    expect(r.status).toBe("ok");
    expect(r.reply).toBe(ERROR_REPLY);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: "error" }));
  });

  it("only catches brain failures: a throwing authorize rejects handle() (the documented contract)", async () => {
    let turns = 0;
    const brain: GatewayBrain = { async runTurn() { turns += 1; return "never"; } };
    const runner = createGatewayRunner({ brain, authorize: () => { throw new Error("allowlist unavailable"); } });
    await expect(runner.handle(dm("c1", "hi", "m1"))).rejects.toThrow("allowlist unavailable");
    expect(turns).toBe(0);
  });

  it("serializes turns for the same session (no interleave)", async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const brain: GatewayBrain = {
      async runTurn({ text }) {
        order.push(`start:${text}`);
        if (text === "first") { await gate; }
        order.push(`end:${text}`);
        return text;
      }
    };
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const p1 = runner.handle(dm("c1", "first"));
    const p2 = runner.handle(dm("c1", "second"));
    release?.();
    await Promise.all([p1, p2]);
    // second must not start until first ends (same session serialization)
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
  });
});

describe("createGatewayWebhookRegistry (echo, sync reply in the response)", () => {
  function registry(opts: { secret?: string; authorize?: () => boolean } = {}) {
    const runner = createGatewayRunner({ brain: echoBrain(), authorize: opts.authorize ?? (() => true) });
    const reg = createGatewayWebhookRegistry({ runner });
    reg.register({ platform: ECHO_PLATFORM, secret: opts.secret, decode: decodeEchoBody, replayWindowSec: 0 }); // these tests sign the body only
    return reg;
  }
  function signed(body: string) {
    return { platform: ECHO_PLATFORM, rawBody: body, header: headers({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }) };
  }

  it("404s an unknown platform", async () => {
    const reg = registry({ secret: SECRET });
    const r = await reg.handle({ platform: "nope", rawBody: "{}", header: headers({}) });
    expect(r.status).toBe(404);
  });

  it("503s when the secret is unprovisioned (never accepts an unsigned body)", async () => {
    const reg = registry({ secret: undefined });
    const body = JSON.stringify({ chatId: "c1", text: "hi" });
    const r = await reg.handle(signed(body));
    expect(r.status).toBe(503);
    expect(reg.configured(ECHO_PLATFORM)).toBe(false);
  });

  it("401s a bad signature", async () => {
    const reg = registry({ secret: SECRET });
    const body = JSON.stringify({ chatId: "c1", text: "hi" });
    const r = await reg.handle({ platform: ECHO_PLATFORM, rawBody: body, header: headers({ [GATEWAY_SIGNATURE_HEADER]: "sha256=deadbeef" }) });
    expect(r.status).toBe(401);
  });

  it("400s a malformed body (decode throws)", async () => {
    const reg = registry({ secret: SECRET });
    const r = await reg.handle(signed("{not json"));
    expect(r.status).toBe(400);
  });

  it("200s with the agent reply for a valid signed message", async () => {
    const reg = registry({ secret: SECRET });
    const body = JSON.stringify({ chatId: "c1", text: "ping" });
    const r = await reg.handle(signed(body));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status: "ok", reply: "reply(echo:dm:c1): ping" });
  });

  it("200 denied when the runner denies the sender", async () => {
    const reg = registry({ secret: SECRET, authorize: () => false });
    const body = JSON.stringify({ chatId: "c1", text: "ping" });
    const r = await reg.handle(signed(body));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: false, status: "denied" });
  });

  it("dedupes a repeated messageId across deliveries", async () => {
    const reg = registry({ secret: SECRET });
    const body = JSON.stringify({ chatId: "c1", text: "ping", messageId: "m9" });
    expect((await reg.handle(signed(body))).body).toMatchObject({ status: "ok" });
    expect((await reg.handle(signed(body))).body).toMatchObject({ status: "duplicate" });
  });
});

describe("createGatewayWebhookRegistry (async adapter delivery)", () => {
  it("delivers via adapter.send (chunked) and acks 202 for an async platform", async () => {
    const sent: Array<{ chatId: string; content: string }> = [];
    const adapter: PlatformAdapter = {
      platform: "async-x",
      maxMessageLength: 10,
      async send(chatId, content): Promise<SendResult> { sent.push({ chatId, content }); return { success: true }; }
    };
    const runner = createGatewayRunner({
      brain: { async runTurn() { return "0123456789ABCDEFGHIJ"; } }, // 20 chars → 2 chunks at max 10
      authorize: () => true
    });
    const reg = createGatewayWebhookRegistry({ runner });
    reg.register({ platform: "async-x", secret: SECRET, adapter, ackFirst: false, decode: (raw) => decodeEchoBodyAs(raw, "async-x") });
    const body = JSON.stringify({ chatId: "room1", text: "go" });
    const r = await reg.handle({ platform: "async-x", rawBody: body, header: headers({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }) });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ status: "delivered" });
    expect(sent).toEqual([
      { chatId: "room1", content: "0123456789" },
      { chatId: "room1", content: "ABCDEFGHIJ" }
    ]);
  });
});

describe("createGatewayWebhookRegistry (telegram, denied sender)", () => {
  it("answers status 'denied' (not 'delivered') for a denied sender, and sends nothing", async () => {
    const methods: string[] = [];
    const fetch = (async (url: string) => {
      methods.push(String(url).split("/").pop()!);
      return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }) as unknown as typeof globalThis.fetch;
    const runner = createGatewayRunner({ brain: echoBrain(), authorize: (s) => s.userId === "42" });
    const reg = createGatewayWebhookRegistry({ runner });
    reg.register({ platform: "telegram", secret: SECRET, decode: decodeTelegramUpdate, verify: verifyTelegramSecretToken, ackFirst: false, adapter: createTelegramAdapter({ botToken: "123:FAKE", fetch }) });
    const body = JSON.stringify({ update_id: 4, message: { message_id: 40, from: { id: 7, username: "stranger" }, chat: { id: 7, type: "private" }, text: "hi" } });
    const r = await reg.handle({ platform: "telegram", rawBody: body, header: headers({ [TELEGRAM_SECRET_TOKEN_HEADER]: SECRET }) });
    expect(r.body).toMatchObject({ ok: false, status: "denied" });
    expect(methods).not.toContain("sendMessage");
  });
});

/** Helper: decode an echo-shaped body but stamp a different platform (for the async-adapter test). */
function decodeEchoBodyAs(rawBody: string, platform: string): MessageEvent {
  const e = decodeEchoBody(rawBody);
  return { ...e, source: { ...e.source, platform } };
}

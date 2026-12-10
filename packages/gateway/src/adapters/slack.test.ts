import { describe, expect, it } from "vitest";
import {
  createSlackAdapter,
  decodeSlackEvent,
  slackUrlVerificationIntercept,
  verifySlackSignature,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER
} from "./slack.js";
import { hmacSha256Hex } from "../signature.js";
import { createGatewayRunner } from "../runner.js";
import { createGatewayWebhookRegistry, type HeaderAccessor } from "../webhook-registry.js";
import type { GatewayBrain, MessageEvent } from "../types.js";

const SIGNING_SECRET = "slack-signing-secret";
const BOT = "xoxb-token";
const NOW = 1_700_000_000_000; // fixed ms clock
const TS = String(Math.floor(NOW / 1000));

function headers(map: Record<string, string>): HeaderAccessor {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower.get(name.toLowerCase());
}

/** Build a valid Slack signature header for a body at timestamp `ts`. */
function slackSig(body: string, ts = TS): string {
  return `v0=${hmacSha256Hex(SIGNING_SECRET, `v0:${ts}:${body}`)}`;
}
function slackHeaders(body: string, ts = TS): HeaderAccessor {
  return headers({ [SLACK_TIMESTAMP_HEADER]: ts, [SLACK_SIGNATURE_HEADER]: slackSig(body, ts) });
}

function messageEvent(text = "hello"): string {
  return JSON.stringify({ type: "event_callback", team_id: "T1", event: { type: "message", channel: "C42", channel_type: "channel", user: "U9", text, ts: "1700000000.000100" } });
}

describe("verifySlackSignature", () => {
  it("accepts a correctly-signed recent request", () => {
    const body = messageEvent();
    expect(verifySlackSignature(SIGNING_SECRET, body, slackHeaders(body), NOW)).toBe(true);
  });

  it("rejects a wrong secret, a tampered body, missing headers, and a stale timestamp (replay)", () => {
    const body = messageEvent();
    expect(verifySlackSignature("wrong", body, slackHeaders(body), NOW)).toBe(false);
    expect(verifySlackSignature(SIGNING_SECRET, body + "x", slackHeaders(body), NOW)).toBe(false);
    expect(verifySlackSignature(SIGNING_SECRET, body, headers({}), NOW)).toBe(false);
    // timestamp 10 minutes old → outside the 5-minute replay window
    const staleTs = String(Math.floor(NOW / 1000) - 600);
    expect(verifySlackSignature(SIGNING_SECRET, body, slackHeaders(body, staleTs), NOW)).toBe(false);
  });
});

describe("slackUrlVerificationIntercept", () => {
  it("echoes the challenge for a url_verification body and passes through otherwise", () => {
    expect(slackUrlVerificationIntercept(JSON.stringify({ type: "url_verification", challenge: "abc123" }))).toEqual({ status: 200, body: { challenge: "abc123" } });
    expect(slackUrlVerificationIntercept(messageEvent())).toBeUndefined();
    expect(slackUrlVerificationIntercept("{not json")).toBeUndefined();
  });
});

describe("decodeSlackEvent", () => {
  it("decodes app_mention text and thread identity without admitting bots or subtypes", () => {
    const mention = { type: "app_mention", channel: "C42", user: "U9", text: "<@U-bot> hello",
      ts: "1700000000.000200", thread_ts: "1700000000.000100" };
    const body = (extra: Record<string, unknown> = {}) => JSON.stringify({ type: "event_callback", event: { ...mention, ...extra } });
    expect(decodeSlackEvent(body())).toEqual({
      source: { platform: "slack", chatId: "C42", userId: "U9", chatType: "group", threadId: "1700000000.000100" },
      text: "<@U-bot> hello", messageId: "1700000000.000200"
    });
    expect(decodeSlackEvent(body({ bot_id: "B1" }))).toBeUndefined();
    expect(decodeSlackEvent(body({ subtype: "message_changed" }))).toBeUndefined();
  });

  it("decodes a plain user message; DM vs channel; ignores bots, subtypes, non-events", () => {
    const dm = decodeSlackEvent(JSON.stringify({ type: "event_callback", event: { type: "message", channel: "D1", channel_type: "im", user: "U1", text: "hi", ts: "1.1" } }))!;
    expect(dm.source).toMatchObject({ platform: "slack", chatId: "D1", userId: "U1", chatType: "dm" });
    expect(decodeSlackEvent(messageEvent())!.source.chatType).toBe("channel");
    // bot message → ignored (loop guard)
    expect(decodeSlackEvent(JSON.stringify({ type: "event_callback", event: { type: "message", channel: "C1", user: "U1", text: "x", bot_id: "B1", ts: "1" } }))).toBeUndefined();
    // subtype (edit) → ignored
    expect(decodeSlackEvent(JSON.stringify({ type: "event_callback", event: { type: "message", subtype: "message_changed", channel: "C1", user: "U1", text: "x", ts: "1" } }))).toBeUndefined();
    // not an event_callback → ignored
    expect(decodeSlackEvent(JSON.stringify({ type: "something_else" }))).toBeUndefined();
  });
});

describe("createSlackAdapter.send", () => {
  it("POSTs chat.postMessage with the bot token and channel", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (url: string, init?: RequestInit) => { calls.push({ url: String(url), ...(init ? { init } : {}) }); return { json: async () => ({ ok: true, ts: "1700000000.9" }) }; }) as unknown as typeof fetch;
    const adapter = createSlackAdapter({ botToken: BOT, fetch });
    const r = await adapter.send("C42", "hey");
    expect(r).toMatchObject({ success: true, messageId: "1700000000.9" });
    expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(String((calls[0]!.init!.headers as Record<string, string>).authorization)).toBe(`Bearer ${BOT}`);
    expect(JSON.parse(String(calls[0]!.init!.body))).toMatchObject({ channel: "C42", text: "hey" });
  });
});

describe("Slack webhook ingress end-to-end (verify + intercept + decode + delivery)", () => {
  const brain: GatewayBrain = { async runTurn({ text }) { return `echo: ${text}`; } };

  function registry(sends: Array<{ chatId: string; content: string }>) {
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const reg = createGatewayWebhookRegistry({ runner });
    reg.register({
      platform: "slack",
      secret: SIGNING_SECRET,
      decode: decodeSlackEvent,
      verify: (s, b, h) => verifySlackSignature(s, b, h, NOW),
      intercept: slackUrlVerificationIntercept,
      adapter: { platform: "slack", maxMessageLength: 3900, async send(chatId, content) { sends.push({ chatId, content }); return { success: true }; } }
    });
    return reg;
  }

  it("answers a url_verification handshake with the challenge (no turn)", async () => {
    const reg = registry([]);
    const body = JSON.stringify({ type: "url_verification", challenge: "xyz" });
    const r = await reg.handle({ platform: "slack", rawBody: body, header: slackHeaders(body) });
    await reg.settled();
    expect(r).toEqual({ status: 200, body: { challenge: "xyz" } });
  });

  it("runs a real message and delivers the reply; rejects a bad signature", async () => {
    const sends: Array<{ chatId: string; content: string }> = [];
    const reg = registry(sends);
    const body = messageEvent("ping");
    const ok = await reg.handle({ platform: "slack", rawBody: body, header: slackHeaders(body) });
    await reg.settled();
    expect(ok.status).toBe(202);
    expect(sends).toEqual([{ chatId: "C42", content: "echo: ping" }]);

    const bad = await reg.handle({ platform: "slack", rawBody: body, header: headers({ [SLACK_TIMESTAMP_HEADER]: TS, [SLACK_SIGNATURE_HEADER]: "v0=deadbeef" }) });
    expect(bad.status).toBe(401);
  });

  it("answers a threaded message in its thread: chat.postMessage carries the inbound thread_ts", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return { json: async () => ({ ok: true, ts: "1700000001.1" }) };
    }) as unknown as typeof fetch;
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const reg = createGatewayWebhookRegistry({ runner });
    reg.register({
      platform: "slack",
      secret: SIGNING_SECRET,
      decode: decodeSlackEvent,
      verify: (s, b, h) => verifySlackSignature(s, b, h, NOW),
      adapter: createSlackAdapter({ botToken: BOT, fetch })
    });
    const threaded = JSON.stringify({
      type: "event_callback",
      event: { type: "message", channel: "C42", channel_type: "channel", user: "U9", text: "in thread", ts: "1700000000.000200", thread_ts: "1700000000.000100" }
    });
    expect((await reg.handle({ platform: "slack", rawBody: threaded, header: slackHeaders(threaded) })).status).toBe(202);
    await reg.settled();
    expect(bodies).toEqual([{ channel: "C42", text: "echo: in thread", thread_ts: "1700000000.000100" }]);

    const topLevel = messageEvent("top level");
    expect((await reg.handle({ platform: "slack", rawBody: topLevel, header: slackHeaders(topLevel) })).status).toBe(202);
    await reg.settled();
    expect(bodies[1]).toEqual({ channel: "C42", text: "echo: top level" });
  });
});

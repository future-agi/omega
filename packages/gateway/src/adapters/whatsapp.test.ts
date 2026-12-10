import { describe, expect, it } from "vitest";
import {
  createWhatsAppAdapter,
  decodeWhatsAppMessage,
  decodeWhatsAppMessages,
  verifyWhatsAppSignature,
  whatsAppChallenge,
  WHATSAPP_GRAPH_API_VERSION,
  WHATSAPP_SIGNATURE_HEADER
} from "./whatsapp.js";
import { signHmacHeader } from "../signature.js";
import { createGatewayRunner } from "../runner.js";
import { createGatewayWebhookRegistry, type HeaderAccessor } from "../webhook-registry.js";
import type { GatewayBrain } from "../types.js";

const APP_SECRET = "wa-app-secret";
const VERIFY_TOKEN = "my-verify-token";
const ACCESS = "wa-access-token";
const PHONE_ID = "12345";

function headers(map: Record<string, string>): HeaderAccessor {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower.get(name.toLowerCase());
}
function query(map: Record<string, string>): HeaderAccessor {
  return (name) => (name in map ? map[name] : undefined);
}

function inboundText(text = "hello", from = "15551234567"): string {
  return JSON.stringify({
    entry: [{ changes: [{ value: {
      contacts: [{ wa_id: from, profile: { name: "Ada" } }],
      messages: [{ from, id: "wamid.1", type: "text", text: { body: text } }]
    } }] }]
  });
}

describe("verifyWhatsAppSignature (x-hub-signature-256, same primitive as GitHub)", () => {
  it("accepts a correct signature and rejects a wrong secret / tampered body / missing header", () => {
    const body = inboundText();
    expect(verifyWhatsAppSignature(APP_SECRET, body, headers({ [WHATSAPP_SIGNATURE_HEADER]: signHmacHeader(APP_SECRET, body) }))).toBe(true);
    expect(verifyWhatsAppSignature("wrong", body, headers({ [WHATSAPP_SIGNATURE_HEADER]: signHmacHeader(APP_SECRET, body) }))).toBe(false);
    expect(verifyWhatsAppSignature(APP_SECRET, body + "x", headers({ [WHATSAPP_SIGNATURE_HEADER]: signHmacHeader(APP_SECRET, body) }))).toBe(false);
    expect(verifyWhatsAppSignature(APP_SECRET, body, headers({}))).toBe(false);
  });
});

describe("whatsAppChallenge (GET registration handshake)", () => {
  const challenge = whatsAppChallenge(VERIFY_TOKEN);
  it("echoes the challenge as text when mode+token match", () => {
    expect(challenge(query({ "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "CH123" }))).toEqual({ status: 200, text: "CH123" });
  });
  it("returns undefined for a wrong token or wrong mode", () => {
    expect(challenge(query({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "CH" }))).toBeUndefined();
    expect(challenge(query({ "hub.mode": "unsubscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "CH" }))).toBeUndefined();
  });
});

describe("decodeWhatsAppMessage", () => {
  it("decodes a text message to a DM keyed by the sender wa_id with the profile name", () => {
    const e = decodeWhatsAppMessage(inboundText("hi", "15550001111"))!;
    expect(e.source).toMatchObject({ platform: "whatsapp", chatId: "15550001111", userId: "15550001111", chatType: "dm", userName: "Ada" });
    expect(e.text).toBe("hi");
    expect(e.messageId).toBe("wamid.1");
  });
  it("ignores status callbacks (no messages) and non-text messages", () => {
    expect(decodeWhatsAppMessage(JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ status: "read" }] } }] }] }))).toBeUndefined();
    expect(decodeWhatsAppMessage(JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: "1", type: "image", id: "m" }] } }] }] }))).toBeUndefined();
  });
});

describe("createWhatsAppAdapter.send", () => {
  it("POSTs the Cloud API /messages endpoint with the access token", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (url: string, init?: RequestInit) => { calls.push({ url: String(url), ...(init ? { init } : {}) }); return { json: async () => ({ messages: [{ id: "wamid.out" }] }) }; }) as unknown as typeof fetch;
    const adapter = createWhatsAppAdapter({ accessToken: ACCESS, phoneNumberId: PHONE_ID, fetch });
    const r = await adapter.send("15559998888", "reply text");
    expect(r).toMatchObject({ success: true, messageId: "wamid.out" });
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/${PHONE_ID}/messages`);
    expect(String((calls[0]!.init!.headers as Record<string, string>).authorization)).toBe(`Bearer ${ACCESS}`);
    expect(JSON.parse(String(calls[0]!.init!.body))).toMatchObject({ messaging_product: "whatsapp", to: "15559998888", type: "text", text: { body: "reply text" } });
  });
});

describe("createWhatsAppAdapter graphApiVersion", () => {
  const capture = () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => { urls.push(String(url)); return { json: async () => ({ messages: [{ id: "wamid.v" }] }) }; }) as unknown as typeof fetch;
    return { urls, fetch };
  };
  it("defaults to the pinned Graph API version and exports it", async () => {
    const { urls, fetch } = capture();
    await createWhatsAppAdapter({ accessToken: ACCESS, phoneNumberId: PHONE_ID, fetch }).send("1", "x");
    expect(WHATSAPP_GRAPH_API_VERSION).toBe("v25.0");
    expect(urls).toEqual([`https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/${PHONE_ID}/messages`]);
  });
  it("sends to the Graph API version you name", async () => {
    const { urls, fetch } = capture();
    await createWhatsAppAdapter({ accessToken: ACCESS, phoneNumberId: PHONE_ID, fetch, graphApiVersion: "v26.0" }).send("1", "x");
    expect(urls).toEqual([`https://graph.facebook.com/v26.0/${PHONE_ID}/messages`]);
  });
  it("refuses a version that is not vNN.N, before any call", () => {
    expect(() => createWhatsAppAdapter({ accessToken: ACCESS, phoneNumberId: PHONE_ID, graphApiVersion: "25" })).toThrow(/graphApiVersion must look like "v25\.0"/);
    expect(() => createWhatsAppAdapter({ accessToken: ACCESS, phoneNumberId: PHONE_ID, graphApiVersion: "v25.0/../x" })).toThrow(/graphApiVersion/);
  });
});

describe("WhatsApp webhook ingress end-to-end", () => {
  const brain: GatewayBrain = { async runTurn({ text }) { return `echo: ${text}`; } };

  it("verifies the signature, runs the turn, delivers via the adapter (202); GET handshake echoes the challenge", async () => {
    const sends: Array<{ chatId: string; content: string }> = [];
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const reg = createGatewayWebhookRegistry({ runner });
    reg.register({
      platform: "whatsapp",
      secret: APP_SECRET,
      decode: decodeWhatsAppMessage,
      verify: verifyWhatsAppSignature,
      verifyChallenge: whatsAppChallenge(VERIFY_TOKEN),
      adapter: { platform: "whatsapp", maxMessageLength: 4096, async send(chatId, content) { sends.push({ chatId, content }); return { success: true }; } }
    });

    // POST message
    const body = inboundText("ping", "15557778888");
    const r = await reg.handle({ platform: "whatsapp", rawBody: body, header: headers({ [WHATSAPP_SIGNATURE_HEADER]: signHmacHeader(APP_SECRET, body) }) });
    expect(r.status).toBe(202);
    await reg.settled();
    expect(sends).toEqual([{ chatId: "15557778888", content: "echo: ping" }]);

    // GET registration handshake
    const challenge = reg.handleChallenge({ platform: "whatsapp", query: query({ "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "ECHO_ME" }) });
    expect(challenge).toEqual({ status: 200, text: "ECHO_ME" });

    // bad signature
    const bad = await reg.handle({ platform: "whatsapp", rawBody: body, header: headers({ [WHATSAPP_SIGNATURE_HEADER]: "sha256=deadbeef" }) });
    expect(bad.status).toBe(401);
  });

  it("a batch of [image, text, text] runs two turns and sends two replies, in order", async () => {
    const sends: Array<{ chatId: string; content: string }> = [];
    const turns: string[] = [];
    const counting: GatewayBrain = { async runTurn({ text }) { turns.push(text); return `echo: ${text}`; } };
    const reg = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: counting, authorize: () => true }) });
    reg.register({
      platform: "whatsapp",
      secret: APP_SECRET,
      decode: decodeWhatsAppMessages,
      verify: verifyWhatsAppSignature,
      adapter: { platform: "whatsapp", maxMessageLength: 4096, async send(chatId, content) { sends.push({ chatId, content }); return { success: true }; } }
    });
    const body = batch();
    const r = await reg.handle({ platform: "whatsapp", rawBody: body, header: headers({ [WHATSAPP_SIGNATURE_HEADER]: signHmacHeader(APP_SECRET, body) }) });
    expect(r.status).toBe(202);
    await reg.settled();
    expect(turns).toEqual(["first", "second"]);
    expect(sends).toEqual([{ chatId: "15551234567", content: "echo: first" }, { chatId: "15551234567", content: "echo: second" }]);
    expect(r.body).toMatchObject({ ok: true, messages: [{ status: "accepted" }, { status: "accepted" }] });
  });
});

function batch(): string {
  const from = "15551234567";
  return JSON.stringify({
    entry: [{ changes: [{ value: {
      contacts: [{ wa_id: from, profile: { name: "Ada" } }],
      messages: [
        { from, id: "wamid.img", type: "image", image: { id: "media-1" } },
        { from, id: "wamid.t1", type: "text", text: { body: "first" } },
        { from, id: "wamid.t2", type: "text", text: { body: "second" } }
      ]
    } }] }]
  });
}

describe("decodeWhatsAppMessages", () => {
  it("returns every text message of every change, skipping non-text ones", () => {
    const events = decodeWhatsAppMessages(batch());
    expect(events.map((event) => [event.messageId, event.text])).toEqual([["wamid.t1", "first"], ["wamid.t2", "second"]]);
    expect(decodeWhatsAppMessage(batch())?.text).toBe("first"); // the image no longer hides the text behind it
    expect(decodeWhatsAppMessages(JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ status: "read" }] } }] }] }))).toEqual([]);
  });
});

describe("WhatsApp reply buttons", () => {
  const sendOne = async (body: string, buttons: Array<{ id: string; title: string }>) => {
    const seen: Array<Record<string, unknown>> = [];
    const adapter = createWhatsAppAdapter({ accessToken: ACCESS, phoneNumberId: PHONE_ID,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ messages: [{ id: "wamid.out" }] });
      }) as typeof fetch });
    return { result: await adapter.sendButtons("15550100", body, buttons), seen };
  };
  it("sends an interactive button message with reply buttons", async () => {
    const { result, seen } = await sendOne("Approve?", [{ id: "a.b", title: "Approve" }, { id: "c.d", title: "Reject" }]);
    expect(result).toEqual({ success: true, messageId: "wamid.out" });
    expect(seen).toEqual([{ messaging_product: "whatsapp", recipient_type: "individual", to: "15550100", type: "interactive",
      interactive: { type: "button", body: { text: "Approve?" }, action: { buttons: [
        { type: "reply", reply: { id: "a.b", title: "Approve" } }, { type: "reply", reply: { id: "c.d", title: "Reject" } }] } } }]);
  });
  it("refuses a message Meta would refuse, without sending it", async () => {
    for (const [body, buttons] of [["", [{ id: "a", title: "A" }]], ["x".repeat(1025), [{ id: "a", title: "A" }]], ["ok", []],
      ["ok", [{ id: "a", title: "x".repeat(21) }]], ["ok", [{ id: "y".repeat(257), title: "A" }]],
      ["ok", [1, 2, 3, 4].map(n => ({ id: `i${n}`, title: `T${n}` }))]] as const) {
      const { result, seen } = await sendOne(body, [...buttons]);
      expect(result.success).toBe(false); expect(seen).toEqual([]);
    }
  });
  it("accepts Meta's exact limits, counted in characters: 1024-character body, 20-character title, 256-character id, three buttons", async () => {
    const emoji = "\u{1F600}";
    const { result, seen } = await sendOne(emoji.repeat(1024), [{ id: "i".repeat(256), title: emoji.repeat(20) },
      { id: "b", title: "Two" }, { id: "c", title: "Three" }]);
    expect(result.success).toBe(true); expect(seen).toHaveLength(1);
    const over = await sendOne(emoji.repeat(1025), [{ id: "a", title: "A" }]);
    expect(over.result.success).toBe(false);
    const overTitle = await sendOne("ok", [{ id: "a", title: emoji.repeat(21) }]);
    expect(overTitle.result.success).toBe(false);
  });
  it("refuses an empty or whitespace title, an empty id, duplicate ids, duplicate titles and non-string values", async () => {
    for (const buttons of [[{ id: "a", title: "" }], [{ id: "a", title: "   " }], [{ id: "", title: "A" }],
      [{ id: "a", title: "A" }, { id: "a", title: "B" }], [{ id: "a", title: "A" }, { id: "b", title: "A" }],
      [{ id: 5, title: "A" }], [{ id: "a", title: null }]]) {
      const { result, seen } = await sendOne("ok", buttons as never);
      expect(result.success).toBe(false); expect(seen).toEqual([]);
    }
  });
});

describe("WhatsApp replies quote the inbound message", () => {
  const WAMID = "wamid.HBgLMTU1NTAxMDAVAgASGBQzQUI0QjE2NzlFQjkzRDhGMEMA";
  type Answer = { status: number; body: unknown };
  const sendQuoted = async (replyTo: string | undefined, answers: Answer[] = []) => {
    const seen: Array<Record<string, unknown>> = [];
    const adapter = createWhatsAppAdapter({ accessToken: ACCESS, phoneNumberId: PHONE_ID,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const answer = answers.shift() ?? { status: 200, body: { messages: [{ id: `wamid.out${seen.length}` }] } };
        return Response.json(answer.body, { status: answer.status });
      }) as typeof fetch });
    return { result: await adapter.send("15550100", "Shipped this morning.", replyTo), seen };
  };
  const plain = { messaging_product: "whatsapp", recipient_type: "individual", to: "15550100", type: "text", text: { body: "Shipped this morning." } };
  const invalid = (code: number) => ({ status: 400, body: { error: { message: "(#131009) Parameter value is not valid", code } } });

  it("send adds context.message_id for a wamid replyTo", async () => {
    const { result, seen } = await sendQuoted(WAMID);
    expect(result).toEqual({ success: true, messageId: "wamid.out1" });
    expect(seen).toEqual([{ ...plain, context: { message_id: WAMID } }]);
  });

  it("send omits context for a missing or malformed replyTo", async () => {
    for (const replyTo of [undefined, "", "wamid.", "message-1", "12345", "WAMID.abc", "wamid.a b", "wamid.abc\n", "wamid.a.b", " wamid.abc",
      `wamid.${"a".repeat(257)}`, 42 as unknown as string]) {
      const { result, seen } = await sendQuoted(replyTo);
      expect(result.success).toBe(true);
      expect(seen).toEqual([plain]);
    }
    // The longest id Meta's characters allow is still quoted.
    const longest = `wamid.${"A".repeat(250)}+/=_-9`;
    expect((await sendQuoted(longest)).seen).toEqual([{ ...plain, context: { message_id: longest } }]);
  });

  it("a 400 on a quoted send retries the chunk once unquoted", async () => {
    const refused = await sendQuoted(WAMID, [invalid(131009)]);
    expect(refused.result).toEqual({ success: true, messageId: "wamid.out2" });
    expect(refused.seen).toEqual([{ ...plain, context: { message_id: WAMID } }, plain]);
    // Once only: a second refusal follows the existing failure path, final and not retried.
    const twice = await sendQuoted(WAMID, [invalid(131009), invalid(100)]);
    expect(twice.seen).toEqual([{ ...plain, context: { message_id: WAMID } }, plain]);
    expect(twice.result).toEqual({ success: false, error: "(#131009) Parameter value is not valid", retryable: false });
    // A throttle or another final refusal keeps its quote and its classification; an unquoted 400 is sent once.
    const throttled = await sendQuoted(WAMID, [{ status: 400, body: { error: { message: "Rate limit hit", code: 131056 } } }]);
    expect(throttled.seen).toHaveLength(1); expect(throttled.result).toMatchObject({ success: false, retryable: true });
    const forbidden = await sendQuoted(WAMID, [{ status: 403, body: { error: { message: "Not allowed", code: 10 } } }]);
    expect(forbidden.seen).toHaveLength(1); expect(forbidden.result).toMatchObject({ success: false, retryable: false });
    const unquoted = await sendQuoted(undefined, [invalid(131009)]);
    expect(unquoted.seen).toEqual([plain]); expect(unquoted.result.success).toBe(false);
  });
});

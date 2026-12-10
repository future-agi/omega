import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSlackAdapter, decodeSlackEvent, slackUrlVerificationIntercept, SLACK_SIGNATURE_HEADER, SLACK_TIMESTAMP_HEADER, verifySlackSignature } from "./adapters/slack.js";
import { createGatewayRunner } from "./runner.js";
import {
  GATEWAY_REPLAY_WINDOW_SEC, GATEWAY_SIGNATURE_HEADER, GATEWAY_TIMESTAMP_HEADER, hmacSha256Hex, signHmacHeader, signTimestampedRequest,
  verifyHmacSignature, verifySecretToken, verifyTimestampedSignature
} from "./signature.js";
import { chunkMessage, createGatewayWebhookRegistry, type HeaderAccessor } from "./webhook-registry.js";
import type { GatewayBrain, MessageEvent } from "./types.js";

/** A small deterministic PRNG so the loops are reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
const headers = (map: Record<string, string>): HeaderAccessor => {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower.get(name.toLowerCase());
};

describe("verifyHmacSignature (properties)", () => {
  it("accepts what signHmacHeader signs and rejects every single-character change of body, secret or signature", () => {
    const rand = rng(7);
    for (let i = 0; i < 60; i += 1) {
      const secret = `k${Math.floor(rand() * 1e9)}-é`;
      const body = Array.from({ length: Math.floor(rand() * 40) }, () => String.fromCharCode(32 + Math.floor(rand() * 600))).join("");
      const header = signHmacHeader(secret, body);
      expect(verifyHmacSignature(secret, body, header)).toBe(true);
      expect(verifyHmacSignature(secret, `${body}.`, header)).toBe(false);
      expect(verifyHmacSignature(`${secret}x`, body, header)).toBe(false);
      const at = "sha256=".length + Math.floor(rand() * 64);
      const flipped = header[at] === "0" ? "1" : "0";
      expect(verifyHmacSignature(secret, body, header.slice(0, at) + flipped + header.slice(at + 1))).toBe(false);
    }
  });

  it("rejects malformed headers without throwing: empty, prefix only, wrong algorithm, doubled prefix, non-hex, short, long, odd length", () => {
    const secret = "s";
    const body = "{}";
    const good = hmacSha256Hex(secret, body);
    const bad = ["", "sha256=", "   ", `sha1=${good}`, `sha256=sha256=${good}`, `sha256=${"z".repeat(64)}`, good.slice(1), `${good}00`, `sha256=${good.slice(0, 63)}`, "\u0000".repeat(64)];
    for (const header of bad) {
      expect(() => verifyHmacSignature(secret, body, header)).not.toThrow();
      expect(verifyHmacSignature(secret, body, header), JSON.stringify(header)).toBe(false);
    }
  });

  it("signs the exact bytes: a multi-byte body verifies, and a normalized look-alike does not", () => {
    const body = "café";
    expect(verifyHmacSignature("s", body, signHmacHeader("s", body))).toBe(true);
    expect(verifyHmacSignature("s", "café", signHmacHeader("s", body))).toBe(false);
  });
});

describe("verifySecretToken", () => {
  it("compares bytes: equal accepted; prefix, extension, case change, empty secret and missing value refused", () => {
    expect(verifySecretToken("tok-é", "tok-é")).toBe(true);
    for (const provided of ["tok-", "tok-éé", "TOK-é", "", undefined]) expect(verifySecretToken("tok-é", provided)).toBe(false);
    expect(verifySecretToken("", "")).toBe(false);
  });
});

describe("verifyTimestampedSignature", () => {
  const secret = "ts-secret";
  const body = '{"a":1}';
  const T = 1_800_000_000_000;
  const check = (nowOffsetMs: number, mutate?: (h: Record<string, string>) => void, tolerance?: number) => {
    const signed = signTimestampedRequest(secret, body, T);
    mutate?.(signed);
    return verifyTimestampedSignature(secret, body, headers(signed), { now: () => T + nowOffsetMs, ...(tolerance !== undefined ? { toleranceSec: tolerance } : {}) });
  };

  it("is inclusive at exactly the tolerance edge, in the past and the future, and refuses one second beyond", () => {
    const edge = GATEWAY_REPLAY_WINDOW_SEC * 1000;
    expect(check(edge)).toBe(true);
    expect(check(-edge)).toBe(true);
    expect(check(edge + 1000)).toBe(false);
    expect(check(-edge - 1000)).toBe(false);
  });

  it("clamps a zero or negative tolerance to one second instead of refusing everything or accepting everything", () => {
    expect(check(0, undefined, 0)).toBe(true);
    expect(check(5000, undefined, 0)).toBe(false);
    expect(check(5000, undefined, -50)).toBe(false);
  });

  it("refuses a changed timestamp (the signature covers it), and malformed timestamps", () => {
    expect(check(0, (h) => { h[GATEWAY_TIMESTAMP_HEADER] = String(Number(h[GATEWAY_TIMESTAMP_HEADER]) + 1); })).toBe(false);
    // Each malformed stamp is SIGNED correctly, so only the format check can refuse it.
    for (const stamp of ["1.5", "-1", "1e9", "0x10", "1".repeat(13), "abc"]) {
      const sig = signHmacHeader(secret, `${stamp}.${body}`);
      const now = Number(stamp) * 1000;
      const accepted = verifyTimestampedSignature(secret, body, (n) => (n === GATEWAY_TIMESTAMP_HEADER ? stamp : n === GATEWAY_SIGNATURE_HEADER ? sig : undefined), { now: () => (Number.isFinite(now) ? now : T) });
      expect(accepted, stamp).toBe(false);
    }
  });

  it("refuses a body-only signature, a missing signature and an empty secret", () => {
    expect(check(0, (h) => { h[GATEWAY_SIGNATURE_HEADER] = signHmacHeader(secret, body); })).toBe(false);
    expect(check(0, (h) => { delete h[GATEWAY_SIGNATURE_HEADER]; })).toBe(false);
    expect(verifyTimestampedSignature("", body, headers(signTimestampedRequest("", body, T)), { now: () => T })).toBe(false);
  });
});

describe("verifySlackSignature", () => {
  const secret = "slack-secret";
  const body = "token=x&text=hi";
  const NOW = 1_800_000_000_000;
  const sign = (ts: string, b = body, s = secret) => `v0=${createHmac("sha256", s).update(`v0:${ts}:${b}`).digest("hex")}`;
  const ok = (ts: string, sig: string | undefined, b = body) =>
    verifySlackSignature(secret, b, headers({ ...(sig !== undefined ? { [SLACK_SIGNATURE_HEADER]: sig } : {}), [SLACK_TIMESTAMP_HEADER]: ts }), NOW);

  it("accepts a fresh signature and refuses tampering, wrong scheme, missing parts and an empty secret", () => {
    const ts = String(NOW / 1000);
    expect(ok(ts, sign(ts))).toBe(true);
    expect(ok(ts, sign(ts), `${body}!`)).toBe(false);
    expect(ok(ts, sign(ts, body, "other"))).toBe(false);
    expect(ok(ts, sign(ts).replace("v0=", "v1="))).toBe(false);
    expect(ok(ts, sign(ts).slice(3))).toBe(false);
    expect(ok(ts, undefined)).toBe(false);
    expect(verifySlackSignature("", body, headers({ [SLACK_SIGNATURE_HEADER]: sign(ts, body, ""), [SLACK_TIMESTAMP_HEADER]: ts }), NOW)).toBe(false);
  });

  it("refuses a replay older or newer than five minutes and a timestamp that is not a number", () => {
    const edge = String(NOW / 1000 - 300);
    expect(ok(edge, sign(edge))).toBe(true);
    for (const ts of [String(NOW / 1000 - 301), String(NOW / 1000 + 301), "abc", "Infinity", "NaN"]) {
      expect(ok(ts, sign(ts)), ts).toBe(false);
    }
  });
});

describe("Slack decode", () => {
  const envelope = (event: Record<string, unknown>, type = "event_callback") => JSON.stringify({ type, event });
  it("maps channel types and thread ids, and drops bot messages, subtypes, empty text and missing fields", () => {
    const base = { type: "message", user: "U1", channel: "C1", text: "hi", ts: "1.1" };
    expect(decodeSlackEvent(envelope({ ...base, channel_type: "mpim" }))?.source.chatType).toBe("group");
    expect(decodeSlackEvent(envelope({ ...base, channel_type: "channel", thread_ts: "9.9" }))?.source).toMatchObject({ chatType: "channel", threadId: "9.9" });
    for (const drop of [{ bot_id: "B" }, { subtype: "message_changed" }, { text: "" }, { user: undefined }, { channel: undefined }, { type: "reaction_added" }]) {
      expect(decodeSlackEvent(envelope({ ...base, ...drop })), JSON.stringify(drop)).toBeUndefined();
    }
    expect(decodeSlackEvent(envelope(base, "app_rate_limited"))).toBeUndefined();
    expect(() => decodeSlackEvent("not json")).toThrow();
  });

  it("answers only a well-formed url_verification handshake", () => {
    expect(slackUrlVerificationIntercept('{"type":"url_verification","challenge":"abc"}')).toEqual({ status: 200, body: { challenge: "abc" } });
    for (const raw of ['{"type":"url_verification"}', '{"type":"url_verification","challenge":5}', "garbage", "{}"]) expect(slackUrlVerificationIntercept(raw)).toBeUndefined();
  });

  it("send returns a final failure when Slack refuses the call (not retryable), a retryable one when the network throws", async () => {
    const notOk = createSlackAdapter({ botToken: "t", fetch: (async () => new Response(JSON.stringify({ ok: false, error: "channel_not_found" }))) as typeof fetch });
    expect(await notOk.send("C", "x")).toEqual({ success: false, error: "channel_not_found", retryable: false });
    const down = createSlackAdapter({ botToken: "t", fetch: (async () => { throw new Error("ECONNRESET"); }) as typeof fetch });
    expect(await down.send("C", "x")).toMatchObject({ success: false, error: "ECONNRESET", retryable: true });
  });
});

describe("registry security ordering", () => {
  const brain: GatewayBrain & { turns: string[] } = { turns: [], async runTurn({ text }) { this.turns.push(text); return `r:${text}`; } };
  const secret = "reg-secret";
  const mk = () => {
    brain.turns.length = 0;
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain, authorize: () => true }) });
    const event = (text: string): MessageEvent => ({ source: { platform: "p", chatId: "c", userId: "u", chatType: "dm" }, text });
    registry.register({ platform: "p", secret, decode: (raw) => (raw === "none" ? undefined : raw.startsWith("[") ? (JSON.parse(raw) as string[]).map(event) : event(raw)), intercept: (raw) => (raw === "handshake" ? { status: 200, body: { challenge: "c" } } : undefined) });
    return registry;
  };
  const signed = (raw: string) => headers({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(secret, raw) });

  it("never answers a handshake or runs a turn for an unsigned or wrongly signed request", async () => {
    const registry = mk();
    for (const header of [headers({}), headers({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader("other", "handshake") })]) {
      expect((await registry.handle({ platform: "p", rawBody: "handshake", header })).status).toBe(401);
      expect((await registry.handle({ platform: "p", rawBody: "hello", header })).status).toBe(401);
    }
    expect(brain.turns).toEqual([]);
  });

  it("answers a signed handshake without running a turn; a decoded nothing is a 200 ignored", async () => {
    const registry = mk();
    expect(await registry.handle({ platform: "p", rawBody: "handshake", header: signed("handshake") })).toEqual({ status: 200, body: { challenge: "c" } });
    expect(await registry.handle({ platform: "p", rawBody: "none", header: signed("none") })).toEqual({ status: 200, body: { ok: true, ignored: true } });
    expect(brain.turns).toEqual([]);
  });

  it("runs a batch in order and reports one body per message", async () => {
    const registry = mk();
    const raw = JSON.stringify(["one", "two", "three"]);
    const result = await registry.handle({ platform: "p", rawBody: raw, header: signed(raw) });
    expect(brain.turns).toEqual(["one", "two", "three"]);
    expect((result.body as { messages: unknown[] }).messages).toHaveLength(3);
  });

  it("handleChallenge: 404 unknown platform, 400 when the platform has none, 403 when the check fails", () => {
    const registry = mk();
    expect(registry.handleChallenge({ platform: "zz", query: headers({}) }).status).toBe(404);
    expect(registry.handleChallenge({ platform: "p", query: headers({}) }).status).toBe(400);
    registry.register({ platform: "q", secret, decode: () => undefined, verifyChallenge: () => undefined });
    expect(registry.handleChallenge({ platform: "q", query: headers({}) }).status).toBe(403);
  });

  it("configured() is false for an empty secret and the registry answers 503 for it", async () => {
    const registry = mk();
    registry.register({ platform: "e", secret: "", decode: () => undefined });
    expect(registry.configured("e")).toBe(false);
    expect((await registry.handle({ platform: "e", rawBody: "x", header: headers({}) })).status).toBe(503);
  });
});

describe("chunkMessage (properties)", () => {
  it("never exceeds the limit, keeps every non-newline character in order, and returns at least one chunk", () => {
    const rand = rng(3);
    const alphabet = "ab cd\n\n\néß";
    for (let i = 0; i < 200; i += 1) {
      const text = Array.from({ length: Math.floor(rand() * 120) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join("");
      const max = 1 + Math.floor(rand() * 15);
      const chunks = chunkMessage(text, max);
      expect(chunks.length).toBeGreaterThanOrEqual(1);
      for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(max);
      expect(chunks.join("").replaceAll("\n", "")).toBe(text.replaceAll("\n", ""));
    }
  });
  it("treats a limit below 1 as 1", () => {
    expect(chunkMessage("abc", 0)).toEqual(["a", "b", "c"]);
  });
});

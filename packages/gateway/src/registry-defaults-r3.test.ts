// Registry defaults, round 3: the two limits are importable from the package, the verifier keeps the one-day
// cap on its own, an entry whose window turns unusable after register fails closed, and the Telegram adapter
// keeps its bot token out of the error text a background failure logs.
import { describe, expect, it } from "vitest";
import * as gateway from "./index.js";
import { createGatewayRunner } from "./runner.js";
import { signHmacHeader, signTimestampedRequest, verifyTimestampedSignature } from "./signature.js";
import { createGatewayWebhookRegistry, GATEWAY_SIGNATURE_HEADER, type PlatformWebhookEntry } from "./webhook-registry.js";
import { decodeEchoBody, ECHO_PLATFORM } from "./adapters/echo.js";
import { createTelegramAdapter } from "./adapters/telegram.js";

const SECRET = "registry-defaults-r3-secret";
const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;
const accessor = (map: Record<string, string>) => (name: string) => map[name.toLowerCase()];

describe("the package exports the registry limits its docs name", () => {
  it("exports DEFAULT_MAX_IN_FLIGHT (256) and MAX_REPLAY_WINDOW_SEC (86400) from @omega/gateway", () => {
    const exported = gateway as unknown as Record<string, unknown>;
    expect(exported["DEFAULT_MAX_IN_FLIGHT"]).toBe(256);
    expect(exported["MAX_REPLAY_WINDOW_SEC"]).toBe(86_400);
  });
});

describe("verifyTimestampedSignature caps the window by itself", () => {
  it("refuses a toleranceSec above 86400 instead of accepting a stamp two days old", () => {
    const body = "{}";
    const headers = signTimestampedRequest(SECRET, body, NOW - 2 * DAY_MS);
    for (const toleranceSec of [86_401, 1e12]) {
      expect(verifyTimestampedSignature(SECRET, body, accessor(headers), { toleranceSec, now: () => NOW })).toBe(false);
    }
  });
});

describe("a window that becomes unusable after register fails closed at handle time", () => {
  const body = JSON.stringify({ chatId: "c1", text: "hi" });
  const make = () => {
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async ({ text }) => text }, authorize: () => true }), now: () => NOW });
    const entry: { -readonly [K in keyof PlatformWebhookEntry]: PlatformWebhookEntry[K] } = { platform: ECHO_PLATFORM, secret: SECRET, decode: decodeEchoBody, replayWindowSec: 300 };
    registry.register(entry);
    return { registry, entry };
  };
  it("a NaN or negative window set on the entry after register is a 401, not the body-only scheme", async () => {
    for (const window of [Number.NaN, -5]) {
      const { registry, entry } = make();
      entry.replayWindowSec = window;
      const answer = await registry.handle({ platform: ECHO_PLATFORM, rawBody: body, header: accessor({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }) });
      expect(answer).toEqual({ status: 401, body: { ok: false, reason: "invalid_signature" } });
    }
  });
  it("a window widened past 86400 after register is a 401 for a stamp two days old", async () => {
    const { registry, entry } = make();
    entry.replayWindowSec = 1e12;
    const answer = await registry.handle({ platform: ECHO_PLATFORM, rawBody: body, header: accessor(signTimestampedRequest(SECRET, body, NOW - 2 * DAY_MS)) });
    expect(answer).toEqual({ status: 401, body: { ok: false, reason: "invalid_signature" } });
  });
});

describe("the Telegram adapter keeps its bot token out of error text", () => {
  const botToken = "123456:demo-token";
  const adapter = () => createTelegramAdapter({
    botToken,
    fetch: (async (url: string | URL | Request) => { throw new Error(`request to ${String(url)} failed`); }) as typeof fetch
  });
  it("send and edit replace the token in a thrown fetch error's message with <bot-token>", async () => {
    const tg = adapter();
    const sent = await tg.send("42", "hi");
    const edited = await tg.edit!("42", "7", "hi again");
    for (const result of [sent, edited]) {
      expect(result.success).toBe(false);
      expect(result.error).not.toContain(botToken);
      expect(result.error).toContain("/bot<bot-token>/");
    }
  });
});

import { describe, expect, it } from "vitest";
import { sendWithRetry, SEND_RETRY_MAX_ATTEMPTS, SEND_RETRY_MAX_WAIT_MS } from "./send-retry.js";
import { createSlackAdapter } from "./adapters/slack.js";
import { createTelegramAdapter } from "./adapters/telegram.js";
import { createWhatsAppAdapter } from "./adapters/whatsapp.js";
import { createTeamsAdapter } from "./adapters/teams.js";
import { deliverStreaming } from "./delivery.js";
import type { MessageEvent, PlatformAdapter, SendResult } from "./types.js";

const ok: SendResult = { success: true, messageId: "1" };
const later = (retryAfterMs?: number): SendResult => ({ success: false, error: "throttled", retryable: true, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
function harness(results: SendResult[]) {
  const waits: number[] = []; let calls = 0;
  return { waits, calls: () => calls, run: (options: Parameters<typeof sendWithRetry>[1] = {}) => sendWithRetry(async () => { calls += 1; return results.shift() ?? ok; },
    { random: () => 0, sleep: async (ms) => { waits.push(ms); }, ...options }) };
}

describe("sendWithRetry", () => {
  it("returns a success at once", async () => {
    const h = harness([ok]); expect(await h.run()).toEqual(ok); expect(h.calls()).toBe(1); expect(h.waits).toEqual([]);
  });
  it("honours retryAfterMs, then succeeds", async () => {
    const h = harness([later(2_000), ok]); expect(await h.run()).toEqual(ok); expect(h.waits).toEqual([2_000]);
  });
  it("caps a platform wait at 60 s", async () => {
    const h = harness([later(3_600_000), ok]); await h.run(); expect(h.waits).toEqual([SEND_RETRY_MAX_WAIT_MS]);
    const g = harness([later(90_000), ok]); await g.run({ maxWaitMs: 10_000 }); expect(g.waits).toEqual([10_000]);
    const big = harness([later(90_000), ok]); await big.run({ maxWaitMs: 999_999 }); expect(big.waits).toEqual([SEND_RETRY_MAX_WAIT_MS]);
  });
  it("backs off exponentially with jitter when the platform gave no wait", async () => {
    const h = harness([later(), later(), ok]); await h.run({ random: () => 0.5 }); expect(h.waits).toEqual([750, 1250]);
  });
  it("makes 3 attempts in all by default and returns the last failure", async () => {
    const h = harness([later(1), later(1), later(1), ok]); const result = await h.run();
    expect(result.success).toBe(false); expect(h.calls()).toBe(SEND_RETRY_MAX_ATTEMPTS); expect(h.waits).toHaveLength(2);
  });
  it("does not retry a refusal that is not retryable", async () => {
    const h = harness([{ success: false, error: "chat not found", retryable: false }, ok]);
    expect((await h.run()).success).toBe(false); expect(h.calls()).toBe(1);
    const g = harness([{ success: false, error: "no flag" }, ok]); expect((await g.run()).success).toBe(false); expect(g.calls()).toBe(1);
  });
  it("an aborted signal ends the wait by throwing its reason and makes no further attempt", async () => {
    const controller = new AbortController(); let calls = 0;
    const pending = sendWithRetry(async () => { calls += 1; return later(60_000); }, { signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 20)); controller.abort(new Error("closing"));
    await expect(pending).rejects.toThrow("closing"); expect(calls).toBe(1);
    await expect(sendWithRetry(async () => ok, { signal: controller.signal })).rejects.toThrow("closing");
  });
});

describe("adapters classify a refused send", () => {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => (async () => Response.json(body, { status, headers })) as unknown as typeof fetch;
  it("Telegram: 429 carries parameters.retry_after, 5xx is retryable, 400 is final", async () => {
    const send = (fetch: typeof globalThis.fetch) => createTelegramAdapter({ botToken: "t", fetch }).send("1", "x");
    expect(await send(json({ ok: false, error_code: 429, description: "Too Many Requests: retry after 7", parameters: { retry_after: 7 } }, 429)))
      .toMatchObject({ success: false, retryable: true, retryAfterMs: 7_000 });
    expect(await send(json({ ok: false, error_code: 502, description: "Bad Gateway" }, 502))).toMatchObject({ retryable: true });
    expect(await send(json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, 400))).toMatchObject({ retryable: false });
    expect((await send(json({ ok: false, error_code: 400, description: "x" }, 400))).retryAfterMs).toBeUndefined();
  });
  it("Telegram edit carries the same hints", async () => {
    const edit = await createTelegramAdapter({ botToken: "t", fetch: json({ ok: false, error_code: 429, parameters: { retry_after: 3 } }, 429) }).edit!("1", "2", "x");
    expect(edit).toMatchObject({ success: false, retryable: true, retryAfterMs: 3_000 });
  });
  it("Slack: 429 and ratelimited read Retry-After, 5xx is retryable, channel_not_found is final", async () => {
    const send = (fetch: typeof globalThis.fetch) => createSlackAdapter({ botToken: "t", fetch }).send("C", "x");
    expect(await send(json({ ok: false, error: "ratelimited" }, 429, { "retry-after": "4" }))).toMatchObject({ retryable: true, retryAfterMs: 4_000 });
    expect(await send(json({ ok: false, error: "ratelimited" }))).toMatchObject({ retryable: true });
    expect(await send(json({ ok: false, error: "internal_error" }, 503))).toMatchObject({ retryable: true });
    expect(await send(json({ ok: false, error: "channel_not_found" }))).toMatchObject({ retryable: false });
  });
  it("WhatsApp: 429, 5xx and Meta throttle codes are retryable; Retry-After is read; other refusals are final", async () => {
    const send = (fetch: typeof globalThis.fetch) => createWhatsAppAdapter({ accessToken: "t", phoneNumberId: "1", fetch }).send("5", "x");
    expect(await send(json({ error: { message: "x" } }, 429, { "retry-after": "2" }))).toMatchObject({ retryable: true, retryAfterMs: 2_000 });
    expect(await send(json({ error: { message: "x" } }, 500))).toMatchObject({ retryable: true });
    expect(await send(json({ error: { message: "x", code: 130429 } }, 400))).toMatchObject({ retryable: true });
    expect(await send(json({ error: { message: "x", code: 131047 } }, 400))).toMatchObject({ retryable: false });
  });
  it("Teams: 429 and 5xx are retryable with Retry-After; 400 is final", async () => {
    const make = (status: number, headers: Record<string, string> = {}) => createTeamsAdapter({ appId: "app", appPassword: "p".repeat(16), serviceUrl: "https://smba.trafficmanager.net/teams/",
      fetch: (async (url: string) => String(url).includes("oauth2") ? Response.json({ access_token: "tok", expires_in: 3600 }) : Response.json({ error: "x" }, { status, headers })) as unknown as typeof fetch });
    expect(await make(429, { "retry-after": "3" }).send("conv", "x", "act")).toEqual({ success: false, error: "Teams delivery failed", retryable: true, retryAfterMs: 3_000 });
    expect(await make(503).send("conv", "x", "act")).toMatchObject({ retryable: true });
    expect(await make(400).send("conv", "x", "act")).toEqual({ success: false, error: "Teams delivery failed", retryable: false });
  });
});

describe("deliverStreaming with retry", () => {
  const event: MessageEvent = { platform: "t", source: { chatId: "c", userId: "u", chatType: "dm" }, text: "hi", messageId: "m1" } as MessageEvent;
  const runner = { handle: async () => ({ status: "ok", sessionKey: "k", reply: "x".repeat(10) + "\n\n" + "y".repeat(10) }) } as never;
  it("sends only the chunk that failed again, never one already accepted, and without options too", async () => {
    const sent: string[] = []; let failNext = 1;
    const adapter: PlatformAdapter = { platform: "t", maxMessageLength: 12, async send(_c, text) {
      sent.push(text[0]!); if (text[0] === "y" && failNext-- > 0) return later(0); return ok; } };
    const on = await deliverStreaming({ adapter, runner, event, retry: { sleep: async () => undefined } });
    expect(on.delivered).toBe(true); expect(sent).toEqual(["x", "y", "y"]);
    sent.length = 0; failNext = 1;
    const plain = await deliverStreaming({ adapter, runner, event });
    expect(plain.delivered).toBe(true); expect(sent).toEqual(["x", "y", "y"]);
  });
});

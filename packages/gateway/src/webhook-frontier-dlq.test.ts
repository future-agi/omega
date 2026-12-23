import { describe, expect, it } from "vitest";

import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createMemoryReplayGuard,
  createMemoryWebhookDlq,
  GATEWAY_SIGNATURE_HEADER,
  replayWebhookDeadLetter,
  signHmacHeader,
  signTimestampedRequest,
  type MessageEvent,
  type PlatformAdapter
} from "./index.js";

function makeHeaders(map: Record<string, string>) {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(map)) lower.set(k.toLowerCase(), v);
  return (name: string) => lower.get(name.toLowerCase());
}

describe("gateway webhook frontier: ack-first + retry + DLQ + ingress replay guard", () => {
  it("retries transient ack-first delivery failures and succeeds without landing in DLQ", async () => {
    const secret = ["whsec", "retry", "fixture", "0123456789abcdef"].join("_");
    const dlq = createMemoryWebhookDlq();
    let sendAttempts = 0;
    const adapter: PlatformAdapter = {
      platform: "demo",
      maxMessageLength: 4_000,
      async send(_chatId, text) {
        sendAttempts += 1;
        if (sendAttempts < 3) {
          return { success: false, retryable: true, error: "429 rate limited", retryAfterMs: 1 };
        }
        return { success: true, messageId: `msg-${text.length}` };
      }
    };
    const runner = createGatewayRunner({
      brain: { runTurn: async ({ text }) => `echo:${text}` },
      authorize: () => true
    });
    const registry = createGatewayWebhookRegistry({
      runner,
      dlq,
      retry: { maxAttempts: 4, sleep: async () => {}, random: () => 0 }
    });
    registry.register({
      platform: "demo",
      secret,
      replayWindowSec: 300,
      adapter,
      decode: (raw): MessageEvent => {
        const parsed = JSON.parse(raw) as { chatId: string; userId: string; text: string; id: string };
        return {
          messageId: parsed.id,
          text: parsed.text,
          source: { platform: "demo", chatId: parsed.chatId, userId: parsed.userId }
        };
      }
    });

    const rawBody = JSON.stringify({ chatId: "c1", userId: "u1", text: "hello", id: "m1" });
    const signed = signTimestampedRequest(secret, rawBody);
    const res = await registry.handle({
      platform: "demo",
      rawBody,
      header: makeHeaders(signed)
    });
    expect(res.status).toBe(202);
    await registry.settled();
    expect(sendAttempts).toBe(3);
    expect(dlq.size()).toBe(0);
  });

  it("captures permanently failed ack-first deliveries into DLQ with scrubbed errors and replays cleanly", async () => {
    const secret = ["whsec", "dlq", "fixture", "9876543210fedcba"].join("_");
    const dlq = createMemoryWebhookDlq();
    let failMode = true;
    const deliveredTexts: string[] = [];
    const adapter: PlatformAdapter = {
      platform: "demo",
      maxMessageLength: 4_000,
      async send(_chatId, text) {
        if (failMode) {
          return {
            success: false,
            retryable: true,
            error: "upstream failed with Bearer top_secret_bearer_token_fixture_123456"
          };
        }
        deliveredTexts.push(text);
        return { success: true, messageId: "replayed-1" };
      }
    };
    const runner = createGatewayRunner({
      brain: { runTurn: async ({ text }) => `handled:${text}` },
      authorize: () => true
    });
    const registry = createGatewayWebhookRegistry({
      runner,
      dlq,
      onDeliveryError: () => {},
      retry: { maxAttempts: 2, sleep: async () => {}, random: () => 0 }
    });
    registry.register({
      platform: "demo",
      secret,
      replayWindowSec: 300,
      adapter,
      decode: (raw): MessageEvent => {
        const parsed = JSON.parse(raw) as { chatId: string; userId: string; text: string };
        return {
          text: parsed.text,
          source: { platform: "demo", chatId: parsed.chatId, userId: parsed.userId }
        };
      }
    });

    const rawBody = JSON.stringify({ chatId: "c2", userId: "u2", text: "deploy-alert" });
    const signed = signTimestampedRequest(secret, rawBody);
    const res = await registry.handle({
      platform: "demo",
      rawBody,
      header: makeHeaders(signed)
    });
    expect(res.status).toBe(202);
    await registry.settled();

    const records = dlq.list();
    expect(records).toHaveLength(1);
    expect(records[0]!.lastError).not.toContain("top_secret_bearer_token_fixture_123456");
    expect(records[0]!.lastError).toContain("Bearer [REDACTED]");
    expect(records[0]!.replayed).toBe(false);

    // Operator replays DLQ entry once upstream recovers.
    failMode = false;
    const replay = await replayWebhookDeadLetter({
      dlq,
      id: records[0]!.id,
      adapter,
      runner
    });
    expect(replay.ok).toBe(true);
    expect(replay.record?.replayed).toBe(true);
    expect(deliveredTexts).toEqual(["handled:deploy-alert"]);
    expect(dlq.list()).toHaveLength(0);
    expect(dlq.list({ includeReplayed: true })).toHaveLength(1);
  });

  it.each([["the same runner", true], ["a new runner that shares its record", false]])("replays a message that has an id once, with %s, and marks it only when the reply is out", async (_name, same) => {
    const record = new Set<string>();
    const dedupeStore = { claim: (key: string) => !record.has(key) && record.add(key) !== undefined };
    const event: MessageEvent = { messageId: "m1", text: "hi", source: { platform: "demo", chatId: "c1", userId: "u1" } };
    let up = false;
    let allowed = true;
    const sent: string[] = [];
    const adapter: PlatformAdapter = {
      platform: "demo",
      maxMessageLength: 4_000,
      send: async (_chatId, text) => (up ? { success: sent.push(text) > 0 } : { success: false, error: "down" })
    };
    const start = () => createGatewayRunner({ brain: { runTurn: async ({ text }) => `re:${text}` }, authorize: () => allowed, dedupeStore });
    const first = start();
    const dlq = createMemoryWebhookDlq();
    const registry = createGatewayWebhookRegistry({ runner: first, dlq, onDeliveryError: () => {} });
    registry.register({ platform: "demo", secret: "k", verify: () => true, adapter, decode: () => event });
    await registry.handle({ platform: "demo", rawBody: "{}", header: () => undefined });
    await registry.settled();
    const { id } = dlq.list()[0]!;
    const runner = same ? first : start();
    const replay = (by = runner) => replayWebhookDeadLetter({ dlq, id, adapter, runner: by });

    expect(await replay()).toMatchObject({ ok: false, error: "down" });
    up = true;
    allowed = false;
    expect(await replay()).toMatchObject({ ok: false, error: "no reply was sent: denied" });
    allowed = true;
    // A runner of your own that does not know `again`.
    expect(await replay({ handle: async () => ({ status: "duplicate", sessionKey: "s" }) })).toMatchObject({ ok: false, error: "no reply was sent: duplicate" });
    expect([sent, dlq.list()[0]?.replayed]).toEqual([[], false]);

    const both = await Promise.all([replay(), replay()]);
    expect(both.map(({ ok, record: marked }) => [ok, marked?.replayed])).toEqual([[true, true], [true, true]]);
    expect((await replay()).ok).toBe(true);
    expect(sent).toEqual(["re:hi"]);
    expect((await runner.handle({ ...event })).status).toBe("duplicate"); // the platform's own retry is still one
  });

  it.each(["another process answers it", "the sender check throws", "too many deliveries run"])("runs a delivery that was not accepted when the platform sends it again: %s", async (why) => {
    const secret = ["whsec", "replay", "again", "abcdef0123456789"].join("_");
    let failing = true, end = (): void => undefined;
    const sent: string[] = [];
    const inner = createGatewayRunner({
      brain: { runTurn: ({ text }) => (text === "long" ? new Promise((done) => { end = () => done("long"); }) : Promise.resolve(`re:${text}`)) },
      authorize: () => { if (failing && why === "the sender check throws") { throw new Error("directory down"); } return true; }
    });
    const registry = createGatewayWebhookRegistry({
      runner: { ...inner, handle: async (event, opts) => (failing && why === "another process answers it" ? { status: "duplicate", sessionKey: "k", running: true } : inner.handle(event, opts)) },
      replayGuard: createMemoryReplayGuard(), maxInFlight: 1
    });
    const adapter: PlatformAdapter = { platform: "demo", maxMessageLength: 100, async send(_chat, text) { sent.push(text); return { success: true }; } };
    const ackFirst = why === "too many deliveries run";
    registry.register({ platform: "demo", secret, adapter, ackFirst, decode: (raw): MessageEvent => ({ text: raw, messageId: raw, source: { platform: "demo", chatId: raw, userId: "u" } }) });
    const deliver = (rawBody: string) => registry.handle({ platform: "demo", rawBody, header: makeHeaders({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(secret, rawBody) }) });
    if (ackFirst) { expect((await deliver("long")).status).toBe(202); }

    if (why === "the sender check throws") { await expect(deliver("ping")).rejects.toThrow("directory down"); }
    else { expect((await deliver("ping")).status).toBe(503); }
    failing = false;
    end();
    await registry.settled();
    expect((await deliver("ping")).body).toMatchObject({ ok: true, status: ackFirst ? "accepted" : "delivered" });
    await registry.settled();
    expect(sent.at(-1)).toBe("re:ping");
    expect((await deliver("ping")).body).toEqual({ ok: true, status: "duplicate", replayed: true });
  });

  it("refuses replayed signed webhook deliveries at ingress even when payload has no messageId", async () => {
    let clockMs = 1_700_000_000_000;
    const secret = ["whsec", "replay", "guard", "abcdef0123456789"].join("_");
    const replayGuard = createMemoryReplayGuard({ now: () => clockMs });
    let turns = 0;
    const runner = createGatewayRunner({
      brain: {
        runTurn: async ({ text }) => {
          turns += 1;
          return `turn-${turns}:${text}`;
        }
      },
      authorize: () => true
    });
    const registry = createGatewayWebhookRegistry({
      runner,
      replayGuard,
      now: () => clockMs
    });
    registry.register({
      platform: "demo",
      secret,
      replayWindowSec: 300,
      decode: (raw): MessageEvent => {
        const parsed = JSON.parse(raw) as { chatId: string; userId: string; text: string };
        return {
          text: parsed.text,
          source: { platform: "demo", chatId: parsed.chatId, userId: parsed.userId }
        };
      }
    });

    const rawBody = JSON.stringify({ chatId: "c3", userId: "u3", text: "ping" });
    const signed = signTimestampedRequest(secret, rawBody, clockMs);
    const headers = makeHeaders({ ...signed, "x-omega-delivery-id": "deliv-999" });

    const first = await registry.handle({ platform: "demo", rawBody, header: headers });
    expect(first.status).toBe(200);
    expect(turns).toBe(1);

    // Exact replay within window is blocked at ingress without re-running brain!
    const dup = await registry.handle({ platform: "demo", rawBody, header: headers });
    expect(dup.status).toBe(200);
    expect(dup.body).toEqual({ ok: true, status: "duplicate", replayed: true });
    expect(turns).toBe(1);
  });
});

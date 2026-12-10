import { describe, expect, it } from "vitest";

import {
  createGatewayRunner,
  createGatewayWebhookRegistry,
  createMemoryReplayGuard,
  createMemoryWebhookDlq,
  replayWebhookDeadLetter,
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

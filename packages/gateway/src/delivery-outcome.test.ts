import { describe, expect, it } from "vitest";
import { deliverStreaming } from "./delivery.js";
import { createGatewayRunner } from "./runner.js";
import { createGatewayWebhookRegistry, GATEWAY_SIGNATURE_HEADER } from "./webhook-registry.js";
import { signHmacHeader } from "./signature.js";
import type { MessageEvent, PlatformAdapter, SendResult } from "./types.js";

function event(messageId = "in1", userId = "u1"): MessageEvent {
  return { source: { platform: "test", chatId: "c1", userId, chatType: "dm" }, text: "go", messageId };
}

function adapter(ops: string[], send: () => SendResult = () => ({ success: true, messageId: "m1" })): PlatformAdapter {
  return {
    platform: "test",
    maxMessageLength: 100,
    async send() { ops.push("send"); return send(); },
    async typing() { ops.push("typing"); }
  };
}

const brain = { runTurn: async () => "answer" };

describe("typing indicator waits for admission", () => {
  it("a denied sender sees no typing", async () => {
    const ops: string[] = [];
    const runner = createGatewayRunner({ brain, authorize: () => false });
    const result = await deliverStreaming({ adapter: adapter(ops), runner, event: event() });
    expect(result.status).toBe("denied");
    expect(ops).toEqual([]);
  });

  it("a challenged stranger sees the challenge but no typing", async () => {
    const ops: string[] = [];
    const runner = createGatewayRunner({ brain, gate: () => ({ kind: "challenge", reply: "pair first" }) });
    await deliverStreaming({ adapter: adapter(ops), runner, event: event() });
    expect(ops).toEqual(["send"]);
  });

  it("a duplicate message sees no typing; an admitted one sees typing before the reply", async () => {
    const ops: string[] = [];
    const runner = createGatewayRunner({ brain, authorize: () => true });
    await deliverStreaming({ adapter: adapter(ops), runner, event: event("same") });
    expect(ops).toEqual(["typing", "send"]);
    ops.length = 0;
    const again = await deliverStreaming({ adapter: adapter(ops), runner, event: event("same") });
    expect(again.status).toBe("duplicate");
    expect(ops).toEqual([]);
  });

  it("runner.handle calls onAdmitted only for an admitted turn", async () => {
    let admitted = 0;
    const runner = createGatewayRunner({ brain, authorize: (s) => s.userId === "ok" });
    await runner.handle(event("a", "nope"), { onAdmitted: () => { admitted += 1; } });
    expect(admitted).toBe(0);
    await runner.handle(event("b", "ok"), { onAdmitted: () => { admitted += 1; } });
    expect(admitted).toBe(1);
  });
});

describe("delivery reports whether the platform accepted the reply", () => {
  it("deliverStreaming returns delivered:false with the platform error when send fails", async () => {
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const result = await deliverStreaming({ adapter: adapter([], () => ({ success: false, error: "chat not found" })), runner, event: event() });
    expect(result.delivered).toBe(false);
    expect(result.deliveryError).toBe("chat not found");
  });

  it("deliverStreaming returns delivered:true when every send succeeds", async () => {
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const result = await deliverStreaming({ adapter: adapter([]), runner, event: event() });
    expect(result.delivered).toBe(true);
  });

  it("the webhook answers 202 with ok:false and status send_failed, not delivered", async () => {
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const registry = createGatewayWebhookRegistry({ runner });
    registry.register({
      platform: "test",
      secret: "k",
      decode: () => event(),
      ackFirst: false, // hold the request open so the outcome is in the answer
      adapter: adapter([], () => ({ success: false, error: "Forbidden: bot was blocked by the user" }))
    });
    const body = "{}";
    const result = await registry.handle({
      platform: "test",
      rawBody: body,
      header: (name) => (name === GATEWAY_SIGNATURE_HEADER ? signHmacHeader("k", body) : undefined)
    });
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ ok: false, status: "send_failed", error: "Forbidden: bot was blocked by the user" });
  });
});

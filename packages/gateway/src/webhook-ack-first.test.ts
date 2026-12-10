import { describe, expect, it } from "vitest";
import { createGatewayRunner } from "./runner.js";
import { signHmacHeader } from "./signature.js";
import { createGatewayWebhookRegistry, GATEWAY_SIGNATURE_HEADER, type PlatformWebhookEntry } from "./webhook-registry.js";
import type { MessageEvent, PlatformAdapter } from "./types.js";

const SECRET = "k";
const event: MessageEvent = { source: { platform: "async", chatId: "c1", userId: "u1", chatType: "dm" }, text: "hi", messageId: "m1" };

function request(body = "{}") {
  return { platform: "async", rawBody: body, header: (name: string) => (name === GATEWAY_SIGNATURE_HEADER ? signHmacHeader(SECRET, body) : undefined) };
}

function deferred(): { promise: Promise<string>; resolve: (v: string) => void } {
  let resolve!: (v: string) => void;
  const promise = new Promise<string>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("webhook registry ackFirst", () => {
  it("answers 202 accepted before a slow turn finishes, then still delivers the reply", async () => {
    const gate = deferred();
    const sent: string[] = [];
    const adapter: PlatformAdapter = { platform: "async", maxMessageLength: 100, async send(_c, text) { sent.push(text); return { success: true }; } };
    const runner = createGatewayRunner({ brain: { runTurn: () => gate.promise }, authorize: () => true });
    const registry = createGatewayWebhookRegistry({ runner });
    const entry: PlatformWebhookEntry = { platform: "async", secret: SECRET, decode: () => event, adapter, ackFirst: true };
    registry.register(entry);

    const result = await registry.handle(request());
    expect(result).toEqual({ status: 202, body: { ok: true, status: "accepted" } });
    expect(sent).toEqual([]);

    gate.resolve("slow answer");
    await registry.settled();
    expect(sent).toEqual(["slow answer"]);
  });

  it("reports a background failure to onDeliveryError instead of the HTTP response", async () => {
    const failures: string[] = [];
    const adapter: PlatformAdapter = { platform: "async", maxMessageLength: 100, async send() { throw new Error("socket hang up"); } };
    const runner = createGatewayRunner({ brain: { runTurn: async () => "answer" }, authorize: () => true });
    const registry = createGatewayWebhookRegistry({
      runner,
      onDeliveryError: (error, context) => { failures.push(`${context.platform}: ${error instanceof Error ? error.message : String(error)}`); }
    });
    registry.register({ platform: "async", secret: SECRET, decode: () => event, adapter, ackFirst: true });
    expect((await registry.handle(request())).status).toBe(202);
    await registry.settled();
    expect(failures).toEqual(["async: socket hang up"]);
  });

  it("with ackFirst: false the registry waits for the turn", async () => {
    const sent: string[] = [];
    const adapter: PlatformAdapter = { platform: "async", maxMessageLength: 100, async send(_c, text) { sent.push(text); return { success: true }; } };
    const runner = createGatewayRunner({ brain: { runTurn: async () => "answer" }, authorize: () => true });
    const registry = createGatewayWebhookRegistry({ runner });
    registry.register({ platform: "async", secret: SECRET, decode: () => event, adapter, ackFirst: false });
    const result = await registry.handle(request());
    expect(result.body).toMatchObject({ status: "delivered" });
    expect(sent).toEqual(["answer"]);
  });
});

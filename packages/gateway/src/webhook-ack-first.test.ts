import { describe, expect, it } from "vitest";
import { createGatewayRunner, type GatewayDedupeStore } from "./runner.js";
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

  it.each([["ackFirst: false", true], ["no adapter", false]])("with %s a retry runs the message again when the process answering it crashed, and only then", async (_name, withAdapter) => {
    const record = new Map<string, "running" | "answered">();
    // What the processes share, as `createFsGatewayDedupeStore` keeps it.
    const dedupeStore: GatewayDedupeStore = {
      claim: (key) => !record.has(key) && record.set(key, "answered") !== undefined,
      begin: (key) => record.get(key) ?? (record.set(key, "running"), "started"),
      finish: (key) => { record.set(key, "answered"); }
    };
    const sent: string[] = [];
    const adapter: PlatformAdapter = { platform: "async", maxMessageLength: 100, async send(_c, text) { sent.push(text); return { success: true }; } };
    const start = (runTurn: () => Promise<string>, events = [event]) => {
      const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn }, authorize: () => true, dedupeStore }) });
      registry.register({ platform: "async", secret: SECRET, decode: () => events, ...(withAdapter ? { adapter, ackFirst: false } : {}) });
      return registry;
    };
    const started = deferred();
    void start(() => { started.resolve(""); return new Promise(() => {}); }).handle(request());
    await started.promise;

    const other = start(async () => "answer");
    expect(await other.handle(request())).toEqual({ status: 503, body: { ok: false, reason: "running" } });
    const batch = await start(async () => "answer", [event, { ...event, messageId: "m2" }]).handle(request());
    expect(batch).toMatchObject({ status: 503, body: { ok: false, messages: [{ ok: false, reason: "running" }, { ok: true }] } });

    record.delete("async:c1:m1"); // that process is gone
    expect((await other.handle(request())).body).toMatchObject({ ok: true, status: withAdapter ? "delivered" : "ok" });
    expect(sent).toEqual(withAdapter ? ["answer", "answer"] : []);
    expect((await start(async () => "answer").handle(request())).body).toMatchObject({ status: "duplicate" });
  });

  it("with ackFirst: false reports `replied` only for a reply the platform accepted", async () => {
    const events: string[] = [];
    const runner = createGatewayRunner({ brain: { runTurn: async ({ text }) => text }, authorize: () => true, onEvent: (e) => events.push(e.kind === "error" ? e.error : e.kind) });
    const registry = createGatewayWebhookRegistry({ runner });
    const adapter: PlatformAdapter = { platform: "async", maxMessageLength: 100, async send(_c, text) { return text === "no" ? { success: false, error: "channel_not_found" } : { success: true }; } };
    registry.register({ platform: "async", secret: SECRET, decode: () => [{ ...event, text: "no" }, { ...event, messageId: "m2" }], adapter, ackFirst: false });
    expect((await registry.handle(request())).body).toMatchObject({ messages: [{ status: "send_failed", error: "channel_not_found" }, { status: "delivered" }] });
    expect(events).toEqual(["received", "gave up on message async:c1:m1: its reply could not be delivered: channel_not_found", "received", "replied"]);
  });
});

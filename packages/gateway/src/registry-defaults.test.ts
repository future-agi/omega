// The webhook registry's defaults: early acknowledgement, a signed timestamp for echo, and echo through the pairing gate.
import { describe, expect, it } from "vitest";
import { createGatewayRunner } from "./runner.js";
import { signHmacHeader, signTimestampedRequest } from "./signature.js";
import { createGatewayWebhookRegistry, GATEWAY_SIGNATURE_HEADER } from "./webhook-registry.js";
import { decodeEchoBody, ECHO_PLATFORM } from "./adapters/echo.js";
import { createPairingGate } from "./gate.js";
import { createPairingStore, type PairingRecord } from "./pairing.js";
import { createGatewayIdentityStore, type IdentityLink } from "./identity-store.js";
import type { GatewayBrain, MessageEvent, PlatformAdapter } from "./types.js";

const SECRET = "registry-defaults-secret";
const NOW = 1_800_000_000_000;
const accessor = (map: Record<string, string>) => (name: string) => map[name.toLowerCase()];
const event: MessageEvent = { source: { platform: "async", chatId: "c1", userId: "u1", chatType: "dm" }, text: "hi", messageId: "m1" };
const bodyRequest = (platform: string, body: string) => ({ platform, rawBody: body, header: accessor({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }) });

describe("early acknowledgement is the default for an adapter platform", () => {
  function setup(ackFirst?: boolean) {
    let release!: (text: string) => void;
    const slow = new Promise<string>((resolve) => { release = resolve; });
    const sent: string[] = []; let turns = 0;
    const adapter: PlatformAdapter = { platform: "async", maxMessageLength: 100, async send(_c, text) { sent.push(text); return { success: true }; } };
    const runner = createGatewayRunner({ brain: { runTurn: () => { turns += 1; return slow; } }, authorize: () => true });
    const registry = createGatewayWebhookRegistry({ runner });
    registry.register({ platform: "async", secret: SECRET, decode: () => event, adapter, ...(ackFirst === undefined ? {} : { ackFirst }) });
    return { registry, release, sent, turns: () => turns };
  }
  it("answers 202 accepted before a slow turn ends, a retry of the message runs no second turn, and the reply goes out once", async () => {
    const f = setup();
    expect(await f.registry.handle(bodyRequest("async", "{}"))).toEqual({ status: 202, body: { ok: true, status: "accepted" } });
    expect(f.sent).toEqual([]);
    expect((await f.registry.handle(bodyRequest("async", "{}"))).status).toBe(202); // the caller retried
    f.release("slow answer"); await f.registry.settled();
    expect(f.sent).toEqual(["slow answer"]); expect(f.turns()).toBe(1);
  });
  it("ackFirst: false holds the request open for the turn and its delivery", async () => {
    const f = setup(false);
    const pending = f.registry.handle(bodyRequest("async", "{}"));
    const early = await Promise.race([pending, new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 50))]);
    expect(early).toBe("still open");
    f.release("answer");
    expect((await pending).body).toMatchObject({ status: "delivered" });
    expect(f.sent).toEqual(["answer"]);
  });
  it("a platform with no adapter still answers with the reply, since it rides the response", async () => {
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "inline" }, authorize: () => true }) });
    registry.register({ platform: "plain", secret: SECRET, decode: () => ({ ...event, source: { ...event.source, platform: "plain" } }) });
    expect((await registry.handle(bodyRequest("plain", "{}"))).body).toMatchObject({ reply: "inline" });
  });
});

describe("the echo scheme is timestamped by default", () => {
  const body = JSON.stringify({ chatId: "c1", text: "hi" });
  const make = (extra: { replayWindowSec?: number } = {}) => {
    let t = NOW;
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async ({ text }) => text }, authorize: () => true }), now: () => t });
    registry.register({ platform: ECHO_PLATFORM, secret: SECRET, decode: decodeEchoBody, ...extra });
    return { registry, advance: (ms: number) => { t += ms; }, at: () => t };
  };
  it("refuses a body-only signature, accepts a fresh timestamped one, and refuses it after 300 s", async () => {
    const f = make();
    expect((await f.registry.handle(bodyRequest(ECHO_PLATFORM, body))).status).toBe(401);
    const headers = signTimestampedRequest(SECRET, body, f.at());
    const send = () => f.registry.handle({ platform: ECHO_PLATFORM, rawBody: body, header: accessor(headers) });
    expect((await send()).status).toBe(200);
    f.advance(299_000); expect((await send()).status).toBe(200);
    f.advance(2_000); expect(await send()).toEqual({ status: 401, body: { ok: false, reason: "invalid_signature" } });
  });
  it("replayWindowSec: 0 opts out to the body-only scheme; another window replaces the default", async () => {
    expect((await make({ replayWindowSec: 0 }).registry.handle(bodyRequest(ECHO_PLATFORM, body))).status).toBe(200);
    const f = make({ replayWindowSec: 10 }); const headers = signTimestampedRequest(SECRET, body, f.at());
    f.advance(11_000);
    expect((await f.registry.handle({ platform: ECHO_PLATFORM, rawBody: body, header: accessor(headers) })).status).toBe(401);
  });
  it("leaves every other platform on the body-only scheme", async () => {
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "ok" }, authorize: () => true }) });
    registry.register({ platform: "other", secret: SECRET, decode: () => ({ ...event, source: { ...event.source, platform: "other" } }) });
    expect((await registry.handle(bodyRequest("other", "{}"))).status).toBe(200);
  });
});

describe("echo goes through the pairing gate by default", () => {
  const brain: GatewayBrain = { async runTurn({ text }) { return `ran:${text}`; } };
  const echoEvent: MessageEvent = { source: { platform: ECHO_PLATFORM, chatId: "c1", userId: "u1", chatType: "dm" }, text: "hello", messageId: "m1" };
  function gate(allowPlatforms?: readonly string[]) {
    let pairs: readonly PairingRecord[] = [], links: readonly IdentityLink[] = [];
    const identity = createGatewayIdentityStore({ persistence: { load: () => links, save: (rows) => { links = rows; } } });
    const pairing = createPairingStore({ persistence: { load: () => pairs, save: (rows) => { pairs = rows; } }, salt: "s", generate: () => "ECHO42" });
    return createGatewayRunner({ brain, gate: createPairingGate({ identity, pairing, ...(allowPlatforms === undefined ? {} : { allowPlatforms }) }) });
  }
  it("challenges an unpaired echo sender and does not run the agent", async () => {
    const result = await gate().handle(echoEvent);
    expect(result.status).toBe("challenge"); expect(result.reply).toContain("ECHO42");
  });
  it("allowPlatforms: [\"echo\"] is the explicit bypass for tests", async () => {
    const result = await gate(["echo"]).handle(echoEvent);
    expect(result.status).toBe("ok"); expect(result.reply).toBe("ran:hello");
  });
});

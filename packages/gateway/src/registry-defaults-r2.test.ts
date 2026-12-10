// Registry defaults, round 2: validated replay windows, a cap on background turns, visible background failures,
// and the early-ack guarantees (202 first, retry de-duplicated, failures reported, batches in order).
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGatewayRunner } from "./runner.js";
import { signHmacHeader, signTimestampedRequest, verifyTimestampedSignature } from "./signature.js";
import { createGatewayWebhookRegistry, GATEWAY_SIGNATURE_HEADER } from "./webhook-registry.js";
import { decodeEchoBody, ECHO_PLATFORM } from "./adapters/echo.js";
import type { MessageEvent, PlatformAdapter } from "./types.js";

const SECRET = "registry-defaults-r2-secret";
const NOW = 1_800_000_000_000;
const accessor = (map: Record<string, string>) => (name: string) => map[name.toLowerCase()];
const source = { platform: "async", chatId: "c1", userId: "u1", chatType: "dm" } as const;
const eventOf = (id: string, chatId = "c1"): MessageEvent => ({ source: { ...source, chatId }, text: `text-${id}`, messageId: id });
const request = (body: string) => ({ platform: "async", rawBody: body, header: accessor({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }) });
const gateOf = () => {
  let open!: (text: string) => void;
  const promise = new Promise<string>((resolve) => { open = resolve; });
  return { promise, open };
};
const okAdapter = (sent: string[]): PlatformAdapter => ({ platform: "async", maxMessageLength: 100, async send(_c, text) { sent.push(text); return { success: true }; } });

afterEach(() => { vi.restoreAllMocks(); });

describe("replayWindowSec is validated when the entry is registered", () => {
  const registry = () => createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "ok" }, authorize: () => true }) });
  it.each([Number.NaN, -5, Number.POSITIVE_INFINITY, 86_401, "300" as unknown as number])("refuses %s", (value) => {
    expect(() => registry().register({ platform: ECHO_PLATFORM, secret: SECRET, decode: decodeEchoBody, replayWindowSec: value })).toThrow(TypeError);
  });
  it.each([undefined, 0, 1, 300, 86_400])("accepts %s", (value) => {
    expect(() => registry().register({ platform: ECHO_PLATFORM, secret: SECRET, decode: decodeEchoBody, ...(value === undefined ? {} : { replayWindowSec: value }) })).not.toThrow();
  });
  it("a refused entry is not registered", () => {
    const r = registry();
    expect(() => r.register({ platform: "x", secret: SECRET, decode: decodeEchoBody, replayWindowSec: Number.NaN })).toThrow();
    expect(r.platforms()).toEqual([]);
  });
  it("the verifier itself refuses a NaN or infinite tolerance instead of accepting every stamp", () => {
    const body = "{}"; const headers = signTimestampedRequest(SECRET, body, NOW - 10_000_000);
    for (const toleranceSec of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(verifyTimestampedSignature(SECRET, body, accessor(headers), { toleranceSec, now: () => NOW })).toBe(false);
    }
  });
});

describe("the echo default refuses every unusable timestamp", () => {
  const body = JSON.stringify({ chatId: "c1", text: "hi" });
  const make = () => {
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async ({ text }) => text }, authorize: () => true }), now: () => NOW });
    registry.register({ platform: ECHO_PLATFORM, secret: SECRET, decode: decodeEchoBody });
    return registry;
  };
  const send = (registry: ReturnType<typeof make>, headers: Record<string, string>) => registry.handle({ platform: ECHO_PLATFORM, rawBody: body, header: accessor(headers) });
  it("a future-dated, stale, fractional, non-numeric or empty stamp is a 401", async () => {
    const registry = make();
    for (const stamp of [String(NOW / 1000 + 301), String(NOW / 1000 - 301), `${NOW / 1000}.5`, "abc", "", "NaN", "-1"]) {
      const headers = { "x-omega-gateway-timestamp": stamp, [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, `${stamp}.${body}`) };
      expect((await send(registry, headers)).status).toBe(401);
    }
  });
  it("a valid timestamped request is a 200", async () => {
    expect((await send(make(), signTimestampedRequest(SECRET, body, NOW))).status).toBe(200);
  });
  it("an entry named other than echo using decodeEchoBody gets no default window", async () => {
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "ok" }, authorize: () => true }) });
    registry.register({ platform: "echo-two", secret: SECRET, decode: decodeEchoBody });
    expect((await registry.handle({ platform: "echo-two", rawBody: body, header: accessor({ [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(SECRET, body) }) })).status).toBe(200);
  });
});

describe("background turns are capped", () => {
  function setup(maxInFlight?: number) {
    const gates = new Map<string, ReturnType<typeof gateOf>>(); const sent: string[] = []; let turns = 0;
    const runner = createGatewayRunner({
      brain: { runTurn: ({ text }) => { turns += 1; const g = gateOf(); gates.set(text, g); return g.promise; } },
      authorize: () => true
    });
    const registry = createGatewayWebhookRegistry({ runner, ...(maxInFlight === undefined ? {} : { maxInFlight }) });
    registry.register({ platform: "async", secret: SECRET, decode: (raw) => eventOf(raw, `chat-${raw}`), adapter: okAdapter(sent) });
    return { registry, gates, sent, turns: () => turns };
  }
  it("answers 503 overloaded, starts no turn, and accepts again once a job ends", async () => {
    const f = setup(2);
    expect((await f.registry.handle(request("a"))).status).toBe(202);
    expect((await f.registry.handle(request("b"))).status).toBe(202);
    const refused = await f.registry.handle(request("c"));
    expect(refused).toEqual({ status: 503, body: { ok: false, reason: "overloaded" } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.turns()).toBe(2);
    f.gates.get("text-a")!.open("answer-a");
    await vi.waitFor(() => expect(f.sent).toEqual(["answer-a"]));
    expect((await f.registry.handle(request("c"))).status).toBe(202);
    f.gates.get("text-b")!.open("answer-b"); await vi.waitFor(() => expect(f.gates.has("text-c")).toBe(true));
    f.gates.get("text-c")!.open("answer-c");
    await f.registry.settled();
    expect(f.sent.sort()).toEqual(["answer-a", "answer-b", "answer-c"]);
  });
  it("defaults to 256 background turns", async () => {
    const f = setup();
    for (let i = 0; i < 256; i += 1) { expect((await f.registry.handle(request(`m${i}`))).status).toBe(202); }
    expect((await f.registry.handle(request("overflow"))).status).toBe(503);
    for (const g of f.gates.values()) { g.open("done"); }
    await f.registry.settled();
  });
  it.each([0, -1, Number.NaN, 1.5])("refuses maxInFlight %s", (value) => {
    expect(() => setup(value)).toThrow(TypeError);
  });
  it("does not cap a held-open (ackFirst: false) delivery", async () => {
    const sent: string[] = [];
    const runner = createGatewayRunner({ brain: { runTurn: async () => "ok" }, authorize: () => true });
    const registry = createGatewayWebhookRegistry({ runner, maxInFlight: 1 });
    registry.register({ platform: "async", secret: SECRET, decode: (raw) => eventOf(raw), adapter: okAdapter(sent), ackFirst: false });
    expect((await registry.handle(request("a"))).status).toBe(202);
    expect((await registry.handle(request("b"))).status).toBe(202);
    expect(sent).toEqual(["ok", "ok"]);
  });
});

describe("background failures are visible and reach onDeliveryError", () => {
  it("a failed send reaches onDeliveryError in the default mode", async () => {
    const errors: string[] = [];
    const adapter: PlatformAdapter = { platform: "async", maxMessageLength: 100, async send() { return { success: false, error: "platform refused" }; } };
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "r" }, authorize: () => true }), onDeliveryError: (e) => { errors.push((e as Error).message); } });
    registry.register({ platform: "async", secret: SECRET, decode: () => eventOf("m1"), adapter });
    expect((await registry.handle(request("{}"))).status).toBe(202);
    await registry.settled();
    expect(errors).toEqual(["platform refused"]);
  });
  it("a throwing gate and a throwing authorize reach onDeliveryError", async () => {
    for (const wiring of [{ gate: async () => { throw new Error("identity store unreadable"); } }, { authorize: async () => { throw new Error("authorize boom"); } }]) {
      const errors: string[] = [];
      const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "r" }, ...wiring }), onDeliveryError: (e) => { errors.push((e as Error).message); } });
      registry.register({ platform: "async", secret: SECRET, decode: () => eventOf("m1"), adapter: okAdapter([]) });
      expect((await registry.handle(request("{}"))).status).toBe(202);
      await registry.settled();
      expect(errors).toHaveLength(1);
    }
  });
  it("by default a background failure is logged to stderr with the platform and error, never the message text", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "r" }, gate: async () => { throw new Error("identity store unreadable"); } }) });
    registry.register({ platform: "async", secret: SECRET, decode: () => ({ ...eventOf("m1"), text: "private words" }), adapter: okAdapter([]) });
    await registry.handle(request("{}")); await registry.settled();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("async"); expect(logged[0]).toContain("identity store unreadable");
    expect(logged[0]).not.toContain("private words");
  });
  it("an explicit onDeliveryError replaces the default log", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => "r" }, gate: async () => { throw new Error("x"); } }), onDeliveryError: () => undefined });
    registry.register({ platform: "async", secret: SECRET, decode: () => eventOf("m1"), adapter: okAdapter([]) });
    await registry.handle(request("{}")); await registry.settled();
    expect(spy).not.toHaveBeenCalled();
  });
  it("a brain that throws is the runner's error reply, with no unhandled rejection", async () => {
    const rejections: unknown[] = []; const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    try {
      const sent: string[] = [];
      const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: async () => { throw new Error("model down"); } }, authorize: () => true }) });
      registry.register({ platform: "async", secret: SECRET, decode: () => eventOf("m1"), adapter: okAdapter(sent) });
      await registry.handle(request("{}")); await registry.settled();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sent).toHaveLength(1); expect(rejections).toEqual([]);
    } finally { process.off("unhandledRejection", onRejection); }
  });
});

describe("a gate or authorize that throws does not burn the message id", () => {
  it("a retry of the same message after a throwing gate is run, not refused as a duplicate", async () => {
    let calls = 0;
    const runner = createGatewayRunner({
      brain: { runTurn: async () => "ran" },
      gate: async () => { calls += 1; if (calls === 1) { throw new Error("store unreadable"); } return { kind: "allow" as const, accountId: "a" }; }
    });
    await expect(runner.handle(eventOf("m1"))).rejects.toThrow("store unreadable");
    expect((await runner.handle(eventOf("m1"))).status).toBe("ok");
    expect((await runner.handle(eventOf("m1"))).status).toBe("duplicate");
  });
});

describe("settled and batches", () => {
  it("settled() also waits for background work started by a later request", async () => {
    const sent: string[] = []; const gates: Array<ReturnType<typeof gateOf>> = [];
    const registry = createGatewayWebhookRegistry({ runner: createGatewayRunner({ brain: { runTurn: () => { const g = gateOf(); gates.push(g); return g.promise; } }, authorize: () => true }) });
    registry.register({ platform: "async", secret: SECRET, decode: (raw) => eventOf(raw, raw), adapter: okAdapter(sent) });
    await registry.handle(request("a"));
    let done = false; const waiting = registry.settled().then(() => { done = true; });
    await registry.handle(request("b"));
    gates[0]!.open("one"); await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    gates[1]!.open("two"); await waiting;
    expect(done).toBe(true); expect(sent.sort()).toEqual(["one", "two"]);
  });
  it("a failure of message 1 in a batch does not drop message 2, and they run in order", async () => {
    const order: string[] = []; const errors: string[] = [];
    const adapter: PlatformAdapter = { platform: "async", maxMessageLength: 100, async send(_c, text) { order.push(text); return text === "reply-1" ? { success: false, error: "refused" } : { success: true }; } };
    const registry = createGatewayWebhookRegistry({
      runner: createGatewayRunner({ brain: { runTurn: async ({ text }) => `reply-${text.slice(-1)}` }, authorize: () => true }),
      onDeliveryError: (e) => { errors.push((e as Error).message); }
    });
    registry.register({ platform: "async", secret: SECRET, decode: () => [eventOf("1", "c1"), eventOf("2", "c2")], adapter });
    const result = await registry.handle(request("{}"));
    expect(result.status).toBe(202);
    await registry.settled();
    expect(order).toEqual(["reply-1", "reply-2"]); expect(errors).toEqual(["refused"]);
  });
});

/**
 * Tests for realtime-transport.ts
 *
 * Falsifiable controls verified here:
 *  1. LoopbackRealtimeTransport satisfies OmegaRealtimeTransport contract
 *     (negotiate/send/recv round-trip — frame sent on one side received on other)
 *  2. WebSocketRealtimeTransport satisfies OmegaRealtimeTransport contract
 *     (negotiate/send/recv round-trip via mock WS pair)
 *  3. interrupt() propagates barge-in + stats() reports latency
 *  4. Agent layer is transport-agnostic: same logic over loopback AND fake-ws
 *  5. Custom/WebRTC descriptor slots into the port (seam is real + testable)
 *  6. Determinism: all tests produce identical outcomes across runs
 */

import { describe, it, expect, vi } from "vitest";
import {
  OMEGA_REALTIME_TRANSPORT_PROTOCOL,
  LoopbackRealtimeTransport,
  WebSocketRealtimeTransport,
  createLoopbackRealtimeTransportPair,
  createCustomRealtimeTransport,
  describeRealtimeTransport,
  bindRealtimeTransport,
} from "./realtime-transport.js";
import type {
  OmegaRealtimeTransport,
  OmegaRealtimeMediaFrame,
  OmegaRealtimeTransportKind,
} from "./realtime-transport.js";
import { createRealtimeLoopbackChannelPair } from "./realtime-duplex-transport.js";
import type { WebSocketLike } from "./realtime-duplex-transport.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal test frame. */
function makeFrame(text: string, extra?: Partial<OmegaRealtimeMediaFrame>): OmegaRealtimeMediaFrame {
  return {
    data: new TextEncoder().encode(text),
    ...extra,
  };
}

/** Decode frame data back to a string for assertions. */
function frameText(frame: OmegaRealtimeMediaFrame): string {
  return new TextDecoder().decode(frame.data);
}

/** Wait for all microtasks queued via queueMicrotask (loopback uses them for delivery). */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(() => resolve())));
}

/**
 * Build a symmetric mock WebSocket PAIR that routes send() from one side to
 * message events on the other — a real in-process WS emulation.
 */
function createMockWebSocketPair(): readonly [WebSocketLike, WebSocketLike] {
  const aListeners: Array<(event: { data: unknown }) => void> = [];
  const bListeners: Array<(event: { data: unknown }) => void> = [];

  const wsA: WebSocketLike = {
    send(data: Uint8Array | ArrayBuffer | string) {
      const bytes = typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : data;
      for (const l of [...bListeners]) l({ data: bytes });
    },
    addEventListener(type: "message", listener: (event: { data: unknown }) => void) {
      if (type === "message") aListeners.push(listener);
    },
    close() { /* no-op */ },
  };

  const wsB: WebSocketLike = {
    send(data: Uint8Array | ArrayBuffer | string) {
      const bytes = typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : data;
      for (const l of [...aListeners]) l({ data: bytes });
    },
    addEventListener(type: "message", listener: (event: { data: unknown }) => void) {
      if (type === "message") bListeners.push(listener);
    },
    close() { /* no-op */ },
  };

  return [wsA, wsB];
}

// ---------------------------------------------------------------------------
// 1. Protocol constant
// ---------------------------------------------------------------------------

describe("OMEGA_REALTIME_TRANSPORT_PROTOCOL", () => {
  it("is the /v0 constant", () => {
    expect(OMEGA_REALTIME_TRANSPORT_PROTOCOL).toBe("omega-realtime-transport/v0");
  });
});

// ---------------------------------------------------------------------------
// 2. LoopbackRealtimeTransport — OmegaRealtimeTransport contract
// ---------------------------------------------------------------------------

describe("LoopbackRealtimeTransport", () => {
  it("has kind === loopback", () => {
    const [a] = createLoopbackRealtimeTransportPair();
    expect(a.kind).toBe("loopback");
    a.close();
  });

  it("negotiate() returns a session with the correct kind and protocol echo", async () => {
    const [a] = createLoopbackRealtimeTransportPair();
    const offer = { sdp: "local-offer" };
    const session = await a.negotiate(offer);
    expect(session.kind).toBe("loopback");
    expect(typeof session.sessionId).toBe("string");
    expect(session.sessionId.length).toBeGreaterThan(0);
    expect(session.answer.protocol).toBe(OMEGA_REALTIME_TRANSPORT_PROTOCOL);
    expect(session.answer.echo).toEqual(offer);
    a.close();
  });

  it("uses a UUID-backed session id for each negotiation", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    const [first, second] = await Promise.all([a.negotiate({}), b.negotiate({})]);
    expect(first.sessionId).toMatch(/^omega-rt-loopback_[0-9a-f-]{36}$/u);
    expect(second.sessionId).toMatch(/^omega-rt-loopback_[0-9a-f-]{36}$/u);
    expect(second.sessionId).not.toBe(first.sessionId);
    a.close();
    b.close();
  });

  it("send() → onReceive() round-trip: frame sent on A arrives on B", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    const received: OmegaRealtimeMediaFrame[] = [];
    b.onReceive((frame) => received.push(frame));

    a.send(makeFrame("hello from A"));
    await flushMicrotasks();

    expect(received).toHaveLength(1);
    expect(frameText(received[0]!)).toBe("hello from A");
    a.close();
  });

  it("send() → onReceive() round-trip: frame sent on B arrives on A (bidirectional)", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    const received: OmegaRealtimeMediaFrame[] = [];
    a.onReceive((frame) => received.push(frame));

    b.send(makeFrame("hello from B"));
    await flushMicrotasks();

    expect(received).toHaveLength(1);
    expect(frameText(received[0]!)).toBe("hello from B");
    b.close();
  });

  it("preserves frame fields through the envelope: mimeType, sequence, timestampMs, final", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    const received: OmegaRealtimeMediaFrame[] = [];
    b.onReceive((f) => received.push(f));

    const original: OmegaRealtimeMediaFrame = {
      data: new TextEncoder().encode("pcm-audio"),
      mimeType: "audio/pcm",
      sequence: 42,
      timestampMs: 1000,
      final: true,
    };
    a.send(original);
    await flushMicrotasks();

    expect(received).toHaveLength(1);
    const got = received[0]!;
    expect(frameText(got)).toBe("pcm-audio");
    expect(got.mimeType).toBe("audio/pcm");
    expect(got.sequence).toBe(42);
    expect(got.timestampMs).toBe(1000);
    expect(got.final).toBe(true);
    a.close();
  });

  it("multiple frames are delivered in order", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    const received: string[] = [];
    b.onReceive((f) => received.push(frameText(f)));

    for (let i = 0; i < 5; i++) {
      a.send(makeFrame(`frame-${i}`));
    }
    await flushMicrotasks();

    expect(received).toEqual(["frame-0", "frame-1", "frame-2", "frame-3", "frame-4"]);
    a.close();
  });

  it("send() before negotiate() throws", () => {
    const [channel] = createRealtimeLoopbackChannelPair();
    const t = new LoopbackRealtimeTransport(channel);
    expect(() => t.send(makeFrame("fail"))).toThrow(/negotiate/);
    t.close();
  });

  it("send() after close() throws", async () => {
    const [a] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    a.close();
    expect(() => a.send(makeFrame("fail"))).toThrow(/closed/);
  });

  it("close() is idempotent", async () => {
    const [a] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    expect(() => { a.close(); a.close(); }).not.toThrow();
  });

  it("negotiate() after close() rejects", async () => {
    const [a] = createLoopbackRealtimeTransportPair();
    a.close();
    await expect(a.negotiate({})).rejects.toThrow(/closed/);
  });
});

// ---------------------------------------------------------------------------
// 3. interrupt() propagates + stats() reports
// ---------------------------------------------------------------------------

describe("interrupt()", () => {
  it("does not throw and does not close the transport", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    expect(() => a.interrupt()).not.toThrow();

    // Transport is still usable after interrupt
    const received: OmegaRealtimeMediaFrame[] = [];
    b.onReceive((f) => received.push(f));
    a.send(makeFrame("still works"));
    await flushMicrotasks();

    expect(received).toHaveLength(1);
    expect(frameText(received[0]!)).toBe("still works");
    a.close();
  });

  it("interrupt() + stats() — stats reflect frames sent/received", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    b.onReceive(() => { /* consume */ });

    a.send(makeFrame("f1"));
    a.send(makeFrame("f2"));
    await flushMicrotasks();

    a.interrupt();

    const s = a.stats();
    expect(s.kind).toBe("loopback");
    expect(s.framesSent).toBe(2);
    expect(typeof s.latencyMs).toBe("number");
    expect(typeof s.jitterMs).toBe("number");
    expect(typeof s.droppedFraction).toBe("number");
    a.close();
  });

  it("stats() on receiving end reflects framesReceived", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    b.onReceive(() => { /* consume */ });
    a.send(makeFrame("f1"));
    a.send(makeFrame("f2"));
    a.send(makeFrame("f3"));
    await flushMicrotasks();

    const s = b.stats();
    expect(s.framesReceived).toBe(3);
    a.close();
  });
});

// ---------------------------------------------------------------------------
// 4. WebSocketRealtimeTransport — OmegaRealtimeTransport contract
// ---------------------------------------------------------------------------

describe("WebSocketRealtimeTransport", () => {
  it("has kind === websocket", async () => {
    const [wsA] = createMockWebSocketPair();
    const t = new WebSocketRealtimeTransport(wsA);
    expect(t.kind).toBe("websocket");
    t.close();
  });

  it("negotiate() returns a session with kind === websocket", async () => {
    const [wsA] = createMockWebSocketPair();
    const t = new WebSocketRealtimeTransport(wsA);
    const session = await t.negotiate({ proto: "v0" });
    expect(session.kind).toBe("websocket");
    expect(session.answer.protocol).toBe(OMEGA_REALTIME_TRANSPORT_PROTOCOL);
    t.close();
  });

  it("send() → onReceive() round-trip via mock WS pair", async () => {
    const [wsA, wsB] = createMockWebSocketPair();
    const tA = new WebSocketRealtimeTransport(wsA);
    const tB = new WebSocketRealtimeTransport(wsB);
    await tA.negotiate({});
    await tB.negotiate({});

    const received: OmegaRealtimeMediaFrame[] = [];
    tB.onReceive((f) => received.push(f));

    tA.send(makeFrame("ws-payload"));
    // WS mock is synchronous (no microtask) — received immediately
    expect(received).toHaveLength(1);
    expect(frameText(received[0]!)).toBe("ws-payload");
    tA.close();
    tB.close();
  });

  it("bidirectional: B → A", async () => {
    const [wsA, wsB] = createMockWebSocketPair();
    const tA = new WebSocketRealtimeTransport(wsA);
    const tB = new WebSocketRealtimeTransport(wsB);
    await tA.negotiate({});
    await tB.negotiate({});

    const received: OmegaRealtimeMediaFrame[] = [];
    tA.onReceive((f) => received.push(f));

    tB.send(makeFrame("from-B"));
    expect(received).toHaveLength(1);
    expect(frameText(received[0]!)).toBe("from-B");
    tA.close();
    tB.close();
  });

  it("preserves full frame fields through WS round-trip", async () => {
    const [wsA, wsB] = createMockWebSocketPair();
    const tA = new WebSocketRealtimeTransport(wsA);
    const tB = new WebSocketRealtimeTransport(wsB);
    await tA.negotiate({});
    await tB.negotiate({});

    const received: OmegaRealtimeMediaFrame[] = [];
    tB.onReceive((f) => received.push(f));

    const frame: OmegaRealtimeMediaFrame = {
      data: new TextEncoder().encode("audio-bytes"),
      mimeType: "audio/opus",
      sequence: 7,
      timestampMs: 5000,
      final: false,
    };
    tA.send(frame);

    expect(received).toHaveLength(1);
    const got = received[0]!;
    expect(frameText(got)).toBe("audio-bytes");
    expect(got.mimeType).toBe("audio/opus");
    expect(got.sequence).toBe(7);
    expect(got.timestampMs).toBe(5000);
    expect(got.final).toBe(false);
    tA.close();
    tB.close();
  });

  it("interrupt() does not throw and transport stays open", async () => {
    const [wsA] = createMockWebSocketPair();
    const t = new WebSocketRealtimeTransport(wsA);
    await t.negotiate({});
    expect(() => t.interrupt()).not.toThrow();
    t.close();
  });

  it("receives a frame the socket hands over as a Blob (default binaryType), every field intact", async () => {
    const wire: Uint8Array[] = [];
    const sender = new WebSocketRealtimeTransport({
      send: (data) => void wire.push(data as Uint8Array),
      addEventListener: () => undefined,
    });
    let dispatch: ((event: { data: unknown }) => void) | undefined;
    const receiver = new WebSocketRealtimeTransport({
      send: () => undefined,
      addEventListener: (_type, listener) => {
        dispatch = listener;
      },
    });
    await sender.negotiate({});
    await receiver.negotiate({});
    const received: OmegaRealtimeMediaFrame[] = [];
    receiver.onReceive((f) => received.push(f));

    sender.send(makeFrame("blob-audio", { mimeType: "audio/pcm", sequence: 3, timestampMs: 1234, final: true }));
    sender.send(makeFrame("after-blob", { sequence: 4 }));
    dispatch?.({ data: new Blob([wire[0]!]) }); // as a browser or Node WebSocket delivers it by default
    dispatch?.({ data: wire[1]!.buffer }); // the next frame as an ArrayBuffer must not overtake it

    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received.map(frameText)).toEqual(["blob-audio", "after-blob"]);
    expect(received[0]).toMatchObject({ mimeType: "audio/pcm", sequence: 3, timestampMs: 1234, final: true });
    expect(receiver.stats().framesReceived).toBe(2);
    sender.close();
    receiver.close();
  });

  it("stats() returns a valid shape", async () => {
    const [wsA, wsB] = createMockWebSocketPair();
    const tA = new WebSocketRealtimeTransport(wsA);
    const tB = new WebSocketRealtimeTransport(wsB);
    await tA.negotiate({});
    tB.onReceive(() => { /* consume */ });
    tA.send(makeFrame("stat-test"));

    const s = tA.stats();
    expect(s.kind).toBe("websocket");
    expect(s.framesSent).toBe(1);
    expect(typeof s.latencyMs).toBe("number");
    tA.close();
    tB.close();
  });
});

// ---------------------------------------------------------------------------
// 5. Transport-agnostic agent layer: IDENTICAL behavior over loopback vs WS
// ---------------------------------------------------------------------------

/**
 * This is the core transport-agnostic proof: the same "agent layer" code
 * (agentLayerRoundTrip) runs identically over loopback AND WebSocket transport
 * without knowing which transport it is talking to.
 */
async function agentLayerRoundTrip(
  transportA: OmegaRealtimeTransport,
  transportB: OmegaRealtimeTransport,
  flush: () => Promise<void>
): Promise<{
  sent: string;
  received: string;
  kindA: OmegaRealtimeTransportKind;
  kindB: OmegaRealtimeTransportKind;
  stats: ReturnType<OmegaRealtimeTransport["stats"]>;
}> {
  const receivedOnB: OmegaRealtimeMediaFrame[] = [];

  // Agent layer: bind both via bindRealtimeTransport (transport-agnostic call)
  const bindingA = await bindRealtimeTransport(transportA, {
    onReceive: () => { /* A doesn't need to receive in this test */ },
  });
  await bindRealtimeTransport(transportB, {
    onReceive: (frame) => receivedOnB.push(frame),
  });

  const payload = "agent-payload";
  bindingA.send(makeFrame(payload));
  await flush();

  const received = receivedOnB[0] !== undefined ? frameText(receivedOnB[0]) : "";
  const stats = bindingA.stats();

  bindingA.close();
  // Don't close transportB from here — caller owns it

  return {
    sent: payload,
    received,
    kindA: bindingA.kind,
    kindB: transportB.kind,
    stats,
  };
}

describe("transport-agnostic agent layer", () => {
  it("identical round-trip behavior over loopback", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    const result = await agentLayerRoundTrip(a, b, flushMicrotasks);
    b.close();

    expect(result.sent).toBe(result.received);
    expect(result.kindA).toBe("loopback");
    expect(result.stats.framesSent).toBe(1);
  });

  it("identical round-trip behavior over WebSocket (fake-ws)", async () => {
    const [wsA, wsB] = createMockWebSocketPair();
    const tA = new WebSocketRealtimeTransport(wsA);
    const tB = new WebSocketRealtimeTransport(wsB);
    const result = await agentLayerRoundTrip(tA, tB, async () => { /* WS mock is sync */ });
    tB.close();

    expect(result.sent).toBe(result.received);
    expect(result.kindA).toBe("websocket");
    expect(result.stats.framesSent).toBe(1);
  });

  it("the SAME agent-layer function produces identical outcomes regardless of transport kind", async () => {
    // Loopback run
    const [loopA, loopB] = createLoopbackRealtimeTransportPair();
    const loopResult = await agentLayerRoundTrip(loopA, loopB, flushMicrotasks);
    loopB.close();

    // WebSocket run
    const [wsA, wsB] = createMockWebSocketPair();
    const wsResult = await agentLayerRoundTrip(
      new WebSocketRealtimeTransport(wsA),
      new WebSocketRealtimeTransport(wsB),
      async () => { /* sync */ }
    );
    wsB.close();

    // Both must deliver the same payload content
    expect(loopResult.sent).toBe(loopResult.received);
    expect(wsResult.sent).toBe(wsResult.received);
    expect(loopResult.received).toBe(wsResult.received);
    // Stats shape is identical regardless of kind
    expect(loopResult.stats.framesSent).toBe(wsResult.stats.framesSent);
    expect(typeof loopResult.stats.latencyMs).toBe(typeof wsResult.stats.latencyMs);
  });
});

// ---------------------------------------------------------------------------
// 6. Custom / WebRTC descriptor seam
// ---------------------------------------------------------------------------

describe("custom/WebRTC seam via createCustomRealtimeTransport", () => {
  it("a custom driver (kind=webrtc) slots into the port without modification", async () => {
    // Simulate a future WebRTC driver backed by a loopback channel for testability.
    const [channelA] = createRealtimeLoopbackChannelPair();
    const fakeWebRTCDriver: OmegaRealtimeTransport = new LoopbackRealtimeTransport(channelA);
    // Override kind to simulate "webrtc"
    const customDriver: OmegaRealtimeTransport = {
      get kind() { return "webrtc" as const; },
      negotiate: async (offer) => {
        const inner = await fakeWebRTCDriver.negotiate(offer);
        // The driver owns its session kind — override to "webrtc".
        return { ...inner, kind: "webrtc" as const };
      },
      send: (frame) => fakeWebRTCDriver.send(frame),
      onReceive: (h) => fakeWebRTCDriver.onReceive(h),
      interrupt: () => fakeWebRTCDriver.interrupt(),
      close: () => fakeWebRTCDriver.close(),
      stats: () => ({ ...fakeWebRTCDriver.stats(), kind: "webrtc" as const }),
    };

    const wrapped = createCustomRealtimeTransport(customDriver);
    expect(wrapped.kind).toBe("webrtc");

    const session = await wrapped.negotiate({ sdpOffer: "v=0..." });
    expect(session.kind).toBe("webrtc");
    expect(typeof session.sessionId).toBe("string");

    wrapped.close();
  });

  it("describeRealtimeTransport(webrtc) notes the seam honestly", () => {
    const desc = describeRealtimeTransport("webrtc");
    expect(desc.protocols).toContain("webrtc");
    expect(desc.capabilities.audio).toBe(true);
    // Seam is documented in metadata
    expect(desc.metadata?.["seam"]).toBe(true);
    expect(typeof desc.metadata?.["note"]).toBe("string");
  });

  it("describeRealtimeTransport(sip) notes the seam honestly", () => {
    const desc = describeRealtimeTransport("sip");
    expect(desc.protocols).toContain("sip");
    expect(desc.capabilities.telephony).toBe(true);
    expect(desc.metadata?.["seam"]).toBe(true);
  });

  it("describeRealtimeTransport(pstn) notes the seam honestly", () => {
    const desc = describeRealtimeTransport("pstn");
    expect(desc.protocols).toContain("pstn");
    expect(desc.capabilities.telephony).toBe(true);
    expect(desc.metadata?.["seam"]).toBe(true);
  });

  it("describeRealtimeTransport(loopback) has no seam flag", () => {
    const desc = describeRealtimeTransport("loopback");
    expect(desc.protocols).toContain("data-channel");
    expect(desc.metadata?.["seam"]).toBeUndefined();
  });

  it("describeRealtimeTransport(websocket) has no seam flag", () => {
    const desc = describeRealtimeTransport("websocket");
    expect(desc.protocols).toContain("websocket");
    expect(desc.metadata?.["seam"]).toBeUndefined();
  });

  it("describeRealtimeTransport(custom) covers all runtimes", () => {
    const desc = describeRealtimeTransport("custom");
    expect(desc.protocols).toContain("custom");
    expect(desc.runtimes).toContain("browser");
    expect(desc.runtimes).toContain("server");
    expect(desc.runtimes).toContain("telephony");
  });
});

// ---------------------------------------------------------------------------
// 7. bindRealtimeTransport — governed layer API
// ---------------------------------------------------------------------------

describe("bindRealtimeTransport", () => {
  it("returns a binding with the correct kind, session, and descriptor", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    b.onReceive(() => { /* consume */ });

    const binding = await bindRealtimeTransport(a, {
      onReceive: () => { /* agent handler */ },
    });

    expect(binding.kind).toBe("loopback");
    expect(binding.session.kind).toBe("loopback");
    expect(binding.descriptor.protocols).toContain("data-channel");
    binding.close();
    b.close();
  });

  it("frames sent via binding arrive on the remote transport", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    const received: string[] = [];
    b.onReceive((f) => received.push(frameText(f)));
    await b.negotiate({});

    const binding = await bindRealtimeTransport(a, {
      onReceive: () => { /* agent doesn't receive in this direction */ },
    });
    binding.send(makeFrame("via-binding"));
    await flushMicrotasks();

    expect(received).toHaveLength(1);
    expect(received[0]).toBe("via-binding");
    binding.close();
  });

  it("interrupt() on the binding surfaces without closing the transport", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await b.negotiate({});
    b.onReceive(() => { /* consume */ });

    const binding = await bindRealtimeTransport(a, {
      onReceive: () => { /* agent */ },
    });
    expect(() => binding.interrupt()).not.toThrow();
    // Transport still usable
    expect(() => binding.send(makeFrame("post-interrupt"))).not.toThrow();
    binding.close();
    b.close();
  });

  it("stats() via binding reflects sent frames", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    b.onReceive(() => { /* consume */ });
    await b.negotiate({});

    const binding = await bindRealtimeTransport(a, {
      onReceive: () => { /* agent */ },
    });
    binding.send(makeFrame("stat-frame-1"));
    binding.send(makeFrame("stat-frame-2"));
    await flushMicrotasks();

    const s = binding.stats();
    expect(s.framesSent).toBe(2);
    expect(s.kind).toBe("loopback");
    binding.close();
    b.close();
  });
});

// ---------------------------------------------------------------------------
// 8. Determinism — same input always yields same output
// ---------------------------------------------------------------------------

describe("determinism", () => {
  it("negotiate() with the same offer shape always returns the same structure", async () => {
    const run = async () => {
      const [a] = createLoopbackRealtimeTransportPair();
      const session = await a.negotiate({ token: "abc" });
      a.close();
      return { kind: session.kind, echoToken: (session.answer.echo as Record<string, unknown>)["token"] };
    };

    const [r1, r2, r3] = await Promise.all([run(), run(), run()]);
    expect(r1.kind).toBe("loopback");
    expect(r2.kind).toBe("loopback");
    expect(r3.kind).toBe("loopback");
    expect(r1.echoToken).toBe("abc");
    expect(r2.echoToken).toBe("abc");
    expect(r3.echoToken).toBe("abc");
  });

  it("frame serialization round-trip is deterministic", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    const results: string[] = [];
    b.onReceive((f) => results.push(frameText(f)));

    const frame: OmegaRealtimeMediaFrame = {
      data: new TextEncoder().encode("deterministic"),
      mimeType: "audio/pcm",
      sequence: 99,
      timestampMs: 12345,
      final: true,
    };

    for (let i = 0; i < 3; i++) {
      a.send(frame);
    }
    await flushMicrotasks();

    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r).toBe("deterministic");
    }
    a.close();
  });

  it("vitest mock spy: onReceive handler called exactly once per sent frame", async () => {
    const [a, b] = createLoopbackRealtimeTransportPair();
    await a.negotiate({});
    await b.negotiate({});

    const handler = vi.fn();
    b.onReceive(handler);

    a.send(makeFrame("spy-test-1"));
    a.send(makeFrame("spy-test-2"));
    a.send(makeFrame("spy-test-3"));
    await flushMicrotasks();

    expect(handler).toHaveBeenCalledTimes(3);
    a.close();
  });
});

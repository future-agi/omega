/**
 * Tests for transport-conformance.ts
 *
 * The conformance kit drives ANY `OmegaRealtimeTransport` through protocol +
 * chaos scenarios and returns a deterministic pass/fail report.
 *
 * FALSIFIABILITY is the whole point and is proven both ways:
 *
 *  POSITIVE — a CORRECT transport (real `LoopbackRealtimeTransport` over the kit's
 *    fault-injecting wire) PASSES every applicable scenario.
 *
 *  NEGATIVE — for each chaos scenario, a deliberately-BROKEN fake transport that
 *    mishandles exactly that fault (silently drops on backpressure, hangs/loses on
 *    half-open, accepts a malformed frame, strips sequence so dedup is impossible,
 *    sends before negotiate, etc.) FAILS exactly that scenario. This proves the kit
 *    DETECTS the fault rather than rubber-stamping.
 *
 * Determinism is also asserted: identical inputs produce byte-identical reports.
 */

import { describe, it, expect } from "vitest";
import {
  OMEGA_TRANSPORT_CONFORMANCE_PROTOCOL,
  ALL_CONFORMANCE_SCENARIOS,
  runTransportConformance,
  createFaultInjectingWire,
  conformanceFrame,
  type ConformanceScenarioId,
  type ConformanceReport,
  type ConformanceOptions,
  type WiredTransportPair,
} from "./transport-conformance.js";
import { LoopbackRealtimeTransport } from "./realtime-transport.js";
import type {
  OmegaRealtimeTransport,
  OmegaRealtimeMediaFrame,
  OmegaRealtimeTransportSession,
  OmegaRealtimeTransportStats,
  OmegaRealtimeTransportKind,
} from "./realtime-transport.js";
import type { RealtimeDuplexChannel } from "./realtime-duplex-transport.js";
import { RealtimeWebRtcTransport } from "./realtime-webrtc-transport.js";
import type {
  RtcPeerLike,
  RtcDataChannelLike,
  RtcSessionDescriptionLike,
  WebRtcSignaling,
} from "./realtime-webrtc-transport.js";

// ---------------------------------------------------------------------------
// Positive harness: real loopback transports over the kit's fault wire.
// ---------------------------------------------------------------------------

function loopbackOptions(): ConformanceOptions {
  return {
    makeWiredPair: (): WiredTransportPair => {
      const wire = createFaultInjectingWire();
      return {
        local: new LoopbackRealtimeTransport(wire.localChannel),
        remote: new LoopbackRealtimeTransport(wire.remoteChannel),
        fault: wire.controls,
      };
    },
    makeTransport: (): OmegaRealtimeTransport => {
      // A standalone loopback transport whose channel is a clean local end.
      const wire = createFaultInjectingWire();
      return new LoopbackRealtimeTransport(wire.localChannel);
    },
  };
}

function scenarioResult(report: ConformanceReport, scenario: ConformanceScenarioId) {
  const r = report.scenarios.find((s) => s.scenario === scenario);
  if (r === undefined) throw new Error(`scenario ${scenario} not in report`);
  return r;
}

// ---------------------------------------------------------------------------
// POSITIVE: a correct transport passes everything.
// ---------------------------------------------------------------------------

describe("runTransportConformance — positive (correct loopback transport)", () => {
  it("passes every scenario and reports passed=true", async () => {
    const t = new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
    const report = await runTransportConformance(t, loopbackOptions());

    expect(report.protocol).toBe(OMEGA_TRANSPORT_CONFORMANCE_PROTOCOL);
    expect(report.transportKind).toBe("loopback");
    expect(report.passed).toBe(true);
    expect(report.counts.failed).toBe(0);
    expect(report.counts.skipped).toBe(0);
    expect(report.counts.total).toBe(ALL_CONFORMANCE_SCENARIOS.length);

    for (const s of report.scenarios) {
      expect(s.outcome, `${s.scenario}: ${s.summary}`).toBe("pass");
    }
  });

  it("each scenario carries evidence and all evidence checks are ok on pass", async () => {
    const t = new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
    const report = await runTransportConformance(t, loopbackOptions());
    for (const s of report.scenarios) {
      expect(s.evidence.length, `${s.scenario} has evidence`).toBeGreaterThan(0);
      for (const e of s.evidence) {
        expect(e.ok, `${s.scenario} -> ${e.check}: ${e.detail}`).toBe(true);
      }
    }
  });

  it("carries an honest kit-level residual", async () => {
    const t = new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
    const report = await runTransportConformance(t, loopbackOptions());
    expect(report.residual).toMatch(/SFU|RTCPeerConnection|SIP/);
  });
});

// ---------------------------------------------------------------------------
// DETERMINISM: identical inputs -> identical report (modulo nothing).
// ---------------------------------------------------------------------------

describe("runTransportConformance — determinism", () => {
  it("produces byte-identical reports across runs", async () => {
    const t1 = new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
    const t2 = new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
    const r1 = await runTransportConformance(t1, loopbackOptions());
    const r2 = await runTransportConformance(t2, loopbackOptions());
    expect(JSON.stringify(r2)).toBe(JSON.stringify(r1));
  });
});

// ---------------------------------------------------------------------------
// SCENARIO SELECTION: unselected scenarios are skipped, not failed.
// ---------------------------------------------------------------------------

describe("runTransportConformance — scenario selection", () => {
  it("skips unselected scenarios (neutral, not failing)", async () => {
    const t = new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
    const report = await runTransportConformance(t, {
      ...loopbackOptions(),
      scenarios: ["happy_round_trip"],
    });
    expect(scenarioResult(report, "happy_round_trip").outcome).toBe("pass");
    expect(scenarioResult(report, "ordered_delivery").outcome).toBe("skipped");
    expect(report.passed).toBe(true); // skipped does not fail the run
  });

  it("skips wire-backed scenarios when no makeWiredPair is provided", async () => {
    const t = new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel);
    const report = await runTransportConformance(t, {
      makeTransport: () => new LoopbackRealtimeTransport(createFaultInjectingWire().localChannel),
    });
    // State-machine scenarios run; wire-backed ones skip.
    expect(scenarioResult(report, "negotiate_before_send").outcome).toBe("pass");
    expect(scenarioResult(report, "reconnect_storm").outcome).toBe("pass");
    expect(scenarioResult(report, "happy_round_trip").outcome).toBe("skipped");
    expect(report.passed).toBe(true);
  });
});

// ===========================================================================
// NEGATIVE CONTROLS — deliberately-broken fakes must FAIL the right scenario.
// ===========================================================================
//
// Each broken fake implements OmegaRealtimeTransport directly (NOT a real driver)
// and mishandles exactly one fault class. We wrap it in a WiredTransportPair where
// the fault controls drive a wire the fake reads from, and assert the kit flags
// the corresponding scenario.

// A clean wire-backed fake base that behaves correctly — broken fakes subclass it.
class WireFake implements OmegaRealtimeTransport {
  readonly kind: OmegaRealtimeTransportKind = "custom";
  protected negotiated = false;
  protected closed = false;
  protected framesSent = 0;
  protected framesReceived = 0;
  protected readonly handlers: Array<(f: OmegaRealtimeMediaFrame) => void> = [];

  constructor(protected readonly channel: RealtimeDuplexChannel) {
    this.channel.onMessage((bytes) => {
      if (this.closed) return;
      const frame = this.decode(bytes);
      if (frame !== undefined) {
        this.framesReceived++;
        for (const h of [...this.handlers]) h(frame);
      }
    });
  }

  // Minimal JSON envelope so a broken fake's behavior is easy to reason about.
  protected encode(frame: OmegaRealtimeMediaFrame): Uint8Array {
    const obj = { s: frame.sequence ?? null, t: new TextDecoder().decode(frame.data) };
    return new TextEncoder().encode(JSON.stringify(obj));
  }

  protected decode(bytes: Uint8Array): OmegaRealtimeMediaFrame | undefined {
    try {
      const obj = JSON.parse(new TextDecoder().decode(bytes)) as { s: number | null; t: string };
      const data = new TextEncoder().encode(obj.t);
      return obj.s === null ? { data } : { data, sequence: obj.s };
    } catch {
      // Correct behavior: reject undecodable bytes.
      return undefined;
    }
  }

  negotiate(localOffer: Record<string, unknown>): Promise<OmegaRealtimeTransportSession> {
    if (this.closed) return Promise.reject(new Error("closed"));
    this.negotiated = true;
    return Promise.resolve({
      sessionId: `fake-${this.kind}`,
      kind: this.kind,
      answer: { echo: localOffer },
    });
  }

  send(frame: OmegaRealtimeMediaFrame): void {
    if (this.closed) throw new Error("closed");
    if (!this.negotiated) throw new Error("negotiate() before send()");
    this.framesSent++;
    void this.channel.send(this.encode(frame));
  }

  onReceive(handler: (f: OmegaRealtimeMediaFrame) => void): void {
    this.handlers.push(handler);
  }

  interrupt(): void {
    /* no-op */
  }

  close(): void {
    this.closed = true;
    this.channel.close?.();
  }

  stats(): OmegaRealtimeTransportStats {
    return {
      kind: this.kind,
      latencyMs: 0,
      jitterMs: 0,
      droppedFraction: 0,
      framesSent: this.framesSent,
      framesReceived: this.framesReceived,
    };
  }
}

function fakePairOptions(make: (ch: RealtimeDuplexChannel) => OmegaRealtimeTransport): ConformanceOptions {
  return {
    makeWiredPair: (): WiredTransportPair => {
      const wire = createFaultInjectingWire();
      return {
        local: make(wire.localChannel),
        remote: make(wire.remoteChannel),
        fault: wire.controls,
      };
    },
    makeTransport: () => make(createFaultInjectingWire().localChannel),
  };
}

describe("negative controls — broken transports FAIL the right scenario", () => {
  it("a transport that LIES about framesSent fails dropped_frame", async () => {
    // Broken: send() does NOT increment framesSent, so the kit cannot see the
    // sender counted all sends — the drop is hidden behind a stuck counter.
    class StuckCounterFake extends WireFake {
      override send(frame: OmegaRealtimeMediaFrame): void {
        if (!this.negotiated) throw new Error("negotiate first");
        // framesSent intentionally NOT incremented.
        void this.channel.send(this.encode(frame));
      }
    }
    const report = await runTransportConformance(
      new StuckCounterFake(createFaultInjectingWire().localChannel),
      fakePairOptions((ch) => new StuckCounterFake(ch))
    );
    expect(scenarioResult(report, "dropped_frame").outcome).toBe("fail");
    expect(report.passed).toBe(false);
  });

  it("a transport that STRIPS sequence numbers fails reordered_frames + duplicate_frame", async () => {
    // Broken: decode drops the sequence number, so the consumer cannot detect a
    // reorder and cannot dedup a duplicate.
    class NoSeqFake extends WireFake {
      protected override decode(bytes: Uint8Array): OmegaRealtimeMediaFrame | undefined {
        try {
          const obj = JSON.parse(new TextDecoder().decode(bytes)) as { t: string };
          return { data: new TextEncoder().encode(obj.t) }; // sequence stripped
        } catch {
          return undefined;
        }
      }
    }
    const report = await runTransportConformance(
      new NoSeqFake(createFaultInjectingWire().localChannel),
      fakePairOptions((ch) => new NoSeqFake(ch))
    );
    expect(scenarioResult(report, "reordered_frames").outcome).toBe("fail");
    expect(scenarioResult(report, "duplicate_frame").outcome).toBe("fail");
  });

  it("a transport that ACCEPTS malformed bytes fails malformed_frame", async () => {
    // Broken: decode never rejects — it surfaces garbage as a frame whose text is
    // the raw bytes, so the malformed payload is delivered as a 'valid' frame.
    class AcceptsGarbageFake extends WireFake {
      protected override decode(bytes: Uint8Array): OmegaRealtimeMediaFrame | undefined {
        try {
          const obj = JSON.parse(new TextDecoder().decode(bytes)) as { s: number | null; t: string };
          const data = new TextEncoder().encode(obj.t);
          return obj.s === null ? { data } : { data, sequence: obj.s };
        } catch {
          // BROKEN: surface the raw garbage as a frame instead of rejecting.
          return { data: bytes };
        }
      }
    }
    const report = await runTransportConformance(
      new AcceptsGarbageFake(createFaultInjectingWire().localChannel),
      fakePairOptions((ch) => new AcceptsGarbageFake(ch))
    );
    expect(scenarioResult(report, "malformed_frame").outcome).toBe("fail");
  });

  it("a transport that THROWS on a malformed frame fails malformed_frame (crash, not reject)", async () => {
    class CrashesOnGarbageFake extends WireFake {
      protected override decode(bytes: Uint8Array): OmegaRealtimeMediaFrame | undefined {
        const text = new TextDecoder().decode(bytes);
        const obj = JSON.parse(text) as { s: number | null; t: string }; // throws on garbage -> crash
        const data = new TextEncoder().encode(obj.t);
        return obj.s === null ? { data } : { data, sequence: obj.s };
      }
    }
    const report = await runTransportConformance(
      new CrashesOnGarbageFake(createFaultInjectingWire().localChannel),
      fakePairOptions((ch) => new CrashesOnGarbageFake(ch))
    );
    expect(scenarioResult(report, "malformed_frame").outcome).toBe("fail");
  });

  it("a transport that SILENTLY DROPS on backpressure fails backpressure", async () => {
    // Broken: when more than `cap` frames are in flight (consumer stalled), the
    // fake discards the send instead of buffering -> lossy under pressure.
    class DropsUnderPressureFake extends WireFake {
      private inFlight = 0;
      private readonly cap = 4;
      override send(frame: OmegaRealtimeMediaFrame): void {
        if (this.closed) throw new Error("closed");
        if (!this.negotiated) throw new Error("negotiate first");
        this.framesSent++;
        if (this.inFlight >= this.cap) {
          // BROKEN: silently drop to relieve pressure (no buffer, no error).
          return;
        }
        this.inFlight++;
        void this.channel.send(this.encode(frame));
      }
    }
    const report = await runTransportConformance(
      new DropsUnderPressureFake(createFaultInjectingWire().localChannel),
      { ...fakePairOptions((ch) => new DropsUnderPressureFake(ch)), burst: 8 }
    );
    expect(scenarioResult(report, "backpressure").outcome).toBe("fail");
  });

  it("a transport that AMPLIFIES (resend storm) fails backpressure", async () => {
    // Broken: each send writes the frame to the wire TWICE -> queue grows past
    // sends -> unbounded amplification.
    class AmplifyingFake extends WireFake {
      override send(frame: OmegaRealtimeMediaFrame): void {
        if (this.closed) throw new Error("closed");
        if (!this.negotiated) throw new Error("negotiate first");
        this.framesSent++;
        void this.channel.send(this.encode(frame));
        void this.channel.send(this.encode(frame)); // BROKEN: duplicate on the wire
      }
    }
    const report = await runTransportConformance(
      new AmplifyingFake(createFaultInjectingWire().localChannel),
      { ...fakePairOptions((ch) => new AmplifyingFake(ch)), burst: 6 }
    );
    expect(scenarioResult(report, "backpressure").outcome).toBe("fail");
  });

  it("a transport that does NOT count sends fails half_open (divergence invisible)", async () => {
    // Broken: framesSent stays at the healthy count even though we keep sending into
    // a vanished peer -> the send/arrival divergence is invisible, so a stalled
    // session looks healthy. (No hang: send returns; but the detector is blind.)
    class BlindStatsFake extends WireFake {
      override send(frame: OmegaRealtimeMediaFrame): void {
        if (this.closed) throw new Error("closed");
        if (!this.negotiated) throw new Error("negotiate first");
        // framesSent frozen after the first two sends -> divergence undetectable.
        if (this.framesSent < 2) this.framesSent++;
        void this.channel.send(this.encode(frame));
      }
    }
    const report = await runTransportConformance(
      new BlindStatsFake(createFaultInjectingWire().localChannel),
      { ...fakePairOptions((ch) => new BlindStatsFake(ch)), burst: 6 }
    );
    expect(scenarioResult(report, "half_open").outcome).toBe("fail");
  });

  it("a transport that ACCEPTS send before negotiate fails negotiate_before_send", async () => {
    class NoGuardFake extends WireFake {
      override send(frame: OmegaRealtimeMediaFrame): void {
        if (this.closed) throw new Error("closed");
        // BROKEN: no negotiate guard.
        this.framesSent++;
        void this.channel.send(this.encode(frame));
      }
    }
    const report = await runTransportConformance(
      new NoGuardFake(createFaultInjectingWire().localChannel),
      fakePairOptions((ch) => new NoGuardFake(ch))
    );
    expect(scenarioResult(report, "negotiate_before_send").outcome).toBe("fail");
  });

  it("a transport that THROWS on every negotiate fails reconnect_storm", async () => {
    class WedgedFake extends WireFake {
      override negotiate(): Promise<OmegaRealtimeTransportSession> {
        return Promise.reject(new Error("wedged"));
      }
    }
    const report = await runTransportConformance(
      new WedgedFake(createFaultInjectingWire().localChannel),
      fakePairOptions((ch) => new WedgedFake(ch))
    );
    expect(scenarioResult(report, "reconnect_storm").outcome).toBe("fail");
  });

  it("a transport that LOSES a frame with no drop injected fails happy_round_trip / ordered", async () => {
    // Broken: never writes to the wire -> nothing arrives even on the happy path.
    class SwallowsFake extends WireFake {
      override send(frame: OmegaRealtimeMediaFrame): void {
        if (this.closed) throw new Error("closed");
        if (!this.negotiated) throw new Error("negotiate first");
        this.framesSent++;
        // BROKEN: drop on the floor — never reaches the wire.
      }
    }
    const report = await runTransportConformance(
      new SwallowsFake(createFaultInjectingWire().localChannel),
      fakePairOptions((ch) => new SwallowsFake(ch))
    );
    expect(scenarioResult(report, "happy_round_trip").outcome).toBe("fail");
    expect(scenarioResult(report, "ordered_delivery").outcome).toBe("fail");
  });
});

// ---------------------------------------------------------------------------
// The kit detects double-failure vs isolated failure (no cross-contamination):
// a broken fake fails ONLY the scenarios whose invariant it violates, and the
// independent ones still pass.
// ---------------------------------------------------------------------------

describe("negative controls — failures are isolated to the violated invariant", () => {
  it("the no-guard fake still PASSES happy_round_trip while failing negotiate_before_send", async () => {
    class NoGuardFake extends WireFake {
      override send(frame: OmegaRealtimeMediaFrame): void {
        if (this.closed) throw new Error("closed");
        this.framesSent++;
        void this.channel.send(this.encode(frame));
      }
    }
    const report = await runTransportConformance(
      new NoGuardFake(createFaultInjectingWire().localChannel),
      fakePairOptions((ch) => new NoGuardFake(ch))
    );
    expect(scenarioResult(report, "negotiate_before_send").outcome).toBe("fail");
    expect(scenarioResult(report, "happy_round_trip").outcome).toBe("pass");
    expect(scenarioResult(report, "ordered_delivery").outcome).toBe("pass");
  });
});

// ===========================================================================
// POSITIVE #2 — the REAL WebRTC driver over the kit's fault wire.
//
// This proves the kit is genuinely transport-AGNOSTIC: the same scenarios run
// against a second real driver (RealtimeWebRtcTransport) whose data-channel byte
// plane is routed through the kit's fault-injecting wire. The WebRTC SDP control
// plane is driven by a deterministic in-memory peer/signaling rig (no native dep,
// no network) — exactly as the driver's own unit test does.
// ===========================================================================

// Match the sibling webrtc test's relaxed listener typing so the structural RTC*
// overloads (open/message/close/error) are all assignable from one stored shape.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyListener = (...args: any[]) => void;

// A data channel whose send/receive is backed by a kit RealtimeDuplexChannel leg.
class WireBackedDataChannel implements RtcDataChannelLike {
  readyState = "connecting";
  private readonly listeners = new Map<string, AnyListener[]>();

  constructor(
    readonly label: string,
    private readonly leg: RealtimeDuplexChannel
  ) {
    this.leg.onMessage((bytes) => this.emit("message", { data: bytes }));
  }

  send(data: Uint8Array | ArrayBuffer | string): void {
    const bytes =
      data instanceof Uint8Array
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new TextEncoder().encode(data);
    void this.leg.send(bytes);
  }

  addEventListener(type: string, listener: AnyListener): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  emit(type: string, ...args: unknown[]): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l(...args);
  }

  open(): void {
    this.readyState = "open";
    this.emit("open");
  }

  close(): void {
    this.readyState = "closed";
    this.emit("close");
  }
}

class WirePeer implements RtcPeerLike {
  connectionState = "new";
  createdChannel: WireBackedDataChannel | undefined;
  private readonly listeners = new Map<string, AnyListener[]>();

  constructor(private readonly leg: RealtimeDuplexChannel) {}

  createOffer(): Promise<RtcSessionDescriptionLike> {
    return Promise.resolve({ type: "offer", sdp: "v=0;offer" });
  }
  createAnswer(): Promise<RtcSessionDescriptionLike> {
    return Promise.resolve({ type: "answer", sdp: "v=0;answer" });
  }
  setLocalDescription(): Promise<void> {
    return Promise.resolve();
  }
  setRemoteDescription(): Promise<void> {
    return Promise.resolve();
  }
  createDataChannel(label: string): WireBackedDataChannel {
    const ch = new WireBackedDataChannel(label, this.leg);
    this.createdChannel = ch;
    return ch;
  }
  addEventListener(type: string, listener: AnyListener): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }
  emit(type: string, ...args: unknown[]): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l(...args);
  }
  fireDataChannel(channel: RtcDataChannelLike): void {
    this.emit("datachannel", { channel });
  }
  setConnectionState(state: string): void {
    this.connectionState = state;
    this.emit("connectionstatechange");
  }
  close(): void {
    this.setConnectionState("closed");
  }
}

// Build a wired pair of REAL WebRtc transports over the kit's fault wire.
function makeWebRtcWiredPair(): WiredTransportPair {
  const wire = createFaultInjectingWire();
  const offerPeer = new WirePeer(wire.localChannel);
  const answerPeer = new WirePeer(wire.remoteChannel);

  let offerResolve: ((d: RtcSessionDescriptionLike) => void) | undefined;
  let answerResolve: ((d: RtcSessionDescriptionLike) => void) | undefined;
  const offerRemote = new Promise<RtcSessionDescriptionLike>((r) => (offerResolve = r));
  const answerRemote = new Promise<RtcSessionDescriptionLike>((r) => (answerResolve = r));
  let answerChannel: WireBackedDataChannel | undefined;

  const maybeOpen = (): void => {
    const offerCh = offerPeer.createdChannel;
    if (offerCh && answerChannel) {
      offerPeer.setConnectionState("connected");
      answerPeer.setConnectionState("connected");
      const ac = answerChannel;
      queueMicrotask(() => {
        offerCh.open();
        ac.open();
      });
    }
  };

  const offerSignaling: WebRtcSignaling = {
    sendLocalDescription: (offer) => answerResolve?.(offer),
    waitForRemoteDescription: () => offerRemote,
  };
  const answerSignaling: WebRtcSignaling = {
    sendLocalDescription: (answer) => {
      offerResolve?.(answer);
      const offerCh = offerPeer.createdChannel;
      if (offerCh) {
        answerChannel = new WireBackedDataChannel("remote-accepted", wire.remoteChannel);
        answerPeer.fireDataChannel(answerChannel);
        maybeOpen();
      }
    },
    waitForRemoteDescription: () => answerRemote,
  };

  const local = new RealtimeWebRtcTransport({ peer: offerPeer, signaling: offerSignaling, role: "offerer" });
  const remote = new RealtimeWebRtcTransport({ peer: answerPeer, signaling: answerSignaling, role: "answerer" });
  return { local, remote, fault: wire.controls };
}

describe("runTransportConformance — positive #2 (real WebRTC driver over the fault wire)", () => {
  it("passes the wire-backed conformance + chaos scenarios", async () => {
    // The real WebRtc transport negotiates an SDP handshake; reconnect_storm /
    // negotiate_before_send need a single-instance factory that completes a
    // handshake, which the offerer-only path cannot without its answerer partner —
    // so we run the WIRE-backed battery here (the chaos scenarios), which is the
    // set that exercises the byte plane through the fault controls.
    const probe = makeWebRtcWiredPair().local;
    const report = await runTransportConformance(probe, {
      makeWiredPair: makeWebRtcWiredPair,
      scenarios: [
        "happy_round_trip",
        "ordered_delivery",
        "dropped_frame",
        "reordered_frames",
        "duplicate_frame",
        "half_open",
        "malformed_frame",
        "backpressure",
      ],
    });
    expect(report.transportKind).toBe("webrtc");
    for (const s of report.scenarios) {
      if (s.outcome === "skipped") continue;
      expect(s.outcome, `${s.scenario}: ${s.summary}`).toBe("pass");
    }
    expect(report.counts.failed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Frame helper sanity.
// ---------------------------------------------------------------------------

describe("conformanceFrame", () => {
  it("builds a deterministic sequenced frame", () => {
    const f = conformanceFrame(3, "hi");
    expect(f.sequence).toBe(3);
    expect(new TextDecoder().decode(f.data)).toBe("hi");
    expect(f.mimeType).toBe("application/omega-conformance");
  });
});

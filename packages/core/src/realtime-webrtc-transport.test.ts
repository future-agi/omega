/**
 * Tests for realtime-webrtc-transport.ts
 *
 * A REAL WebRTC transport implementing the OmegaRealtimeTransport port, exercised
 * against an in-memory FAKE RtcPeerLike pair + fake signaling (no native dep, no
 * network). Falsifiable controls verified here:
 *
 *  1. negotiate() completes the SDP handshake: offer -> answer, local + remote
 *     descriptions set on BOTH peers, the reliable data channel reaches "open".
 *  2. A sent frame arrives intact at the peer fake (round-trip over the data channel,
 *     using the canonical frame envelope — composed, not reimplemented).
 *  3. An ICE / connection failure SURFACES (negative: negotiate rejects, send throws,
 *     onConnectionFailure fires) — fail-closed, not a hang.
 *  4. negotiate-before-send guard: send() throws before negotiate (positive + negative).
 *  5. Determinism: identical inputs produce identical session answers + payloads
 *     across repeated runs.
 *  6. interrupt() emits a barge-in control frame + sets the inspectable flag.
 *  7. close() is idempotent and releases the peer connection.
 */

import { describe, it, expect, vi } from "vitest";
import {
  OMEGA_REALTIME_WEBRTC_TRANSPORT_PROTOCOL,
  RealtimeWebRtcTransport,
  createWebRtcRealtimeTransport,
} from "./realtime-webrtc-transport.js";
import type {
  RtcPeerLike,
  RtcDataChannelLike,
  RtcSessionDescriptionLike,
  RtcIceCandidateLike,
  WebRtcSignaling,
} from "./realtime-webrtc-transport.js";
import type { OmegaRealtimeMediaFrame } from "./realtime-transport.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeFrame(text: string, extra?: Partial<OmegaRealtimeMediaFrame>): OmegaRealtimeMediaFrame {
  return { data: new TextEncoder().encode(text), ...extra };
}

function frameText(frame: OmegaRealtimeMediaFrame): string {
  return new TextDecoder().decode(frame.data);
}

function flush(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(() => resolve())));
}

// ---------------------------------------------------------------------------
// In-memory FAKE data channel (one directed leg) + a wired PAIR.
// ---------------------------------------------------------------------------

type Listener = (...args: any[]) => void;

class FakeDataChannel implements RtcDataChannelLike {
  readyState = "connecting";
  peer: FakeDataChannel | undefined;
  readonly sent: Uint8Array[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly label: string) {}

  send(data: Uint8Array | ArrayBuffer | string): void {
    const bytes =
      data instanceof Uint8Array
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new TextEncoder().encode(data);
    // Copy: the wire owns its bytes.
    const frame = bytes.slice();
    this.sent.push(frame);
    // Deliver to the paired channel's "message" listeners on a microtask (async wire).
    const target = this.peer;
    if (target) {
      queueMicrotask(() => target.emit("message", { data: frame }));
    }
  }

  addEventListener(type: string, listener: Listener): void {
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

function wireChannels(a: FakeDataChannel, b: FakeDataChannel): void {
  a.peer = b;
  b.peer = a;
}

// ---------------------------------------------------------------------------
// In-memory FAKE peer connection. Records descriptions; drives connectionState.
// ---------------------------------------------------------------------------

class FakePeer implements RtcPeerLike {
  connectionState = "new";
  localDescription: RtcSessionDescriptionLike | undefined;
  remoteDescription: RtcSessionDescriptionLike | undefined;
  createdChannel: FakeDataChannel | undefined;
  closed = false;

  private readonly listeners = new Map<string, Listener[]>();
  private channelSeq = 0;

  constructor(private readonly sdpTag: string) {}

  createOffer(): Promise<RtcSessionDescriptionLike> {
    return Promise.resolve({ type: "offer", sdp: `v=0;offer;${this.sdpTag}` });
  }

  createAnswer(): Promise<RtcSessionDescriptionLike> {
    return Promise.resolve({ type: "answer", sdp: `v=0;answer;${this.sdpTag}` });
  }

  setLocalDescription(description: RtcSessionDescriptionLike): Promise<void> {
    this.localDescription = description;
    return Promise.resolve();
  }

  setRemoteDescription(description: RtcSessionDescriptionLike): Promise<void> {
    this.remoteDescription = description;
    return Promise.resolve();
  }

  createDataChannel(label: string): FakeDataChannel {
    this.channelSeq += 1;
    const ch = new FakeDataChannel(`${label}#${this.channelSeq}`);
    this.createdChannel = ch;
    return ch;
  }

  addEventListener(type: string, listener: Listener): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  emit(type: string, ...args: unknown[]): void {
    for (const l of [...(this.listeners.get(type) ?? [])]) l(...args);
  }

  /** Fire a "datachannel" event (the remote opened a channel — answerer path). */
  fireDataChannel(channel: RtcDataChannelLike): void {
    this.emit("datachannel", { channel });
  }

  /** Transition connection state and notify listeners. */
  setConnectionState(state: string): void {
    this.connectionState = state;
    this.emit("connectionstatechange");
  }

  /** Fire a local ICE candidate (trickle). */
  fireIceCandidate(candidate: RtcIceCandidateLike | null): void {
    this.emit("icecandidate", { candidate });
  }

  close(): void {
    this.closed = true;
    this.setConnectionState("closed");
  }
}

// ---------------------------------------------------------------------------
// A relay that connects two transports' signaling + drives the handshake to open.
//
// This emulates the role of the signaling server + the SCTP/ICE layer: it relays the
// offer to the answerer and the answer back to the offerer, fires the answerer's
// "datachannel" event, and opens both channels — deterministically, no network.
// ---------------------------------------------------------------------------

interface HandshakeRig {
  readonly offerPeer: FakePeer;
  readonly answerPeer: FakePeer;
  readonly offerSignaling: WebRtcSignaling;
  readonly answerSignaling: WebRtcSignaling;
  /** The fake channels once they exist (offerer-created + answerer-accepted). */
  getOfferChannel(): FakeDataChannel | undefined;
  getAnswerChannel(): FakeDataChannel | undefined;
}

/**
 * Build a connected offerer<->answerer rig. The offerer creates the channel; the rig
 * builds a paired channel on the answerer side, fires its "datachannel" event, wires
 * the two channels, and opens both — once SDP has crossed both ways.
 */
function buildHandshakeRig(): HandshakeRig {
  const offerPeer = new FakePeer("OFFER");
  const answerPeer = new FakePeer("ANSWER");

  let offerResolve: ((d: RtcSessionDescriptionLike) => void) | undefined;
  let answerResolve: ((d: RtcSessionDescriptionLike) => void) | undefined;
  const offerRemote = new Promise<RtcSessionDescriptionLike>((r) => (offerResolve = r));
  const answerRemote = new Promise<RtcSessionDescriptionLike>((r) => (answerResolve = r));

  let answerChannel: FakeDataChannel | undefined;

  const maybeOpen = (): void => {
    const offerCh = offerPeer.createdChannel;
    if (offerCh && answerChannel) {
      offerPeer.setConnectionState("connected");
      answerPeer.setConnectionState("connected");
      // Open both ends (microtask order is irrelevant — both resolve negotiate).
      queueMicrotask(() => {
        offerCh.open();
        answerChannel?.open();
      });
    }
  };

  const offerSignaling: WebRtcSignaling = {
    sendLocalDescription: (offer) => {
      // Offerer's offer -> deliver to answerer's waitForRemoteDescription.
      answerResolve?.(offer);
    },
    waitForRemoteDescription: () => offerRemote, // resolves with the answerer's answer
  };

  const answerSignaling: WebRtcSignaling = {
    sendLocalDescription: (answer) => {
      // Answerer's answer -> deliver to offerer's waitForRemoteDescription.
      offerResolve?.(answer);
      // The answerer accepted the offer + produced an answer: now create + fire the
      // remote data channel and wire it to the offerer's channel.
      const offerCh = offerPeer.createdChannel;
      if (offerCh) {
        answerChannel = new FakeDataChannel("remote-accepted");
        wireChannels(offerCh, answerChannel);
        answerPeer.fireDataChannel(answerChannel);
        maybeOpen();
      }
    },
    waitForRemoteDescription: () => answerRemote, // resolves with the offerer's offer
  };

  return {
    offerPeer,
    answerPeer,
    offerSignaling,
    answerSignaling,
    getOfferChannel: () => offerPeer.createdChannel,
    getAnswerChannel: () => answerChannel,
  };
}

// ---------------------------------------------------------------------------
// 1. SDP handshake completes
// ---------------------------------------------------------------------------

describe("RealtimeWebRtcTransport — SDP handshake", () => {
  it("completes offer->answer, sets local+remote descriptions on both peers, opens the channel", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({
      peer: rig.offerPeer,
      signaling: rig.offerSignaling,
      role: "offerer",
      channelLabel: "media",
    });
    const answerer = new RealtimeWebRtcTransport({
      peer: rig.answerPeer,
      signaling: rig.answerSignaling,
      role: "answerer",
    });

    const [offerSession, answerSession] = await Promise.all([
      offerer.negotiate({ codecs: ["opus"] }),
      answerer.negotiate({}),
    ]);

    // Offerer set a local OFFER and a remote ANSWER.
    expect(rig.offerPeer.localDescription?.type).toBe("offer");
    expect(rig.offerPeer.remoteDescription?.type).toBe("answer");
    // Answerer set a remote OFFER and a local ANSWER.
    expect(rig.answerPeer.remoteDescription?.type).toBe("offer");
    expect(rig.answerPeer.localDescription?.type).toBe("answer");

    // Channels are open.
    expect(rig.getOfferChannel()?.readyState).toBe("open");
    expect(rig.getAnswerChannel()?.readyState).toBe("open");

    // Session answer carries the protocol constant + role + remote SDP type.
    expect(offerSession.kind).toBe("webrtc");
    expect(offerSession.answer["protocol"]).toBe(OMEGA_REALTIME_WEBRTC_TRANSPORT_PROTOCOL);
    expect(offerSession.answer["role"]).toBe("offerer");
    expect(offerSession.answer["remoteSdpType"]).toBe("answer");
    expect(answerSession.answer["role"]).toBe("answerer");
    expect(answerSession.answer["remoteSdpType"]).toBe("offer");

    offerer.close();
    answerer.close();
  });

  it("negotiate is idempotent — second call returns the same session", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({ peer: rig.offerPeer, signaling: rig.offerSignaling });
    const answerer = new RealtimeWebRtcTransport({ peer: rig.answerPeer, signaling: rig.answerSignaling, role: "answerer" });
    await Promise.all([offerer.negotiate({}), answerer.negotiate({})]);
    const again = await offerer.negotiate({ ignored: true });
    expect(again.answer["protocol"]).toBe(OMEGA_REALTIME_WEBRTC_TRANSPORT_PROTOCOL);
    offerer.close();
    answerer.close();
  });
});

// ---------------------------------------------------------------------------
// 2. A sent frame arrives at the peer fake (round-trip over the data channel)
// ---------------------------------------------------------------------------

describe("RealtimeWebRtcTransport — frame transport", () => {
  it("delivers a sent frame to the peer with payload + metadata intact", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({ peer: rig.offerPeer, signaling: rig.offerSignaling });
    const answerer = new RealtimeWebRtcTransport({ peer: rig.answerPeer, signaling: rig.answerSignaling, role: "answerer" });

    const received: OmegaRealtimeMediaFrame[] = [];
    answerer.onReceive((f) => received.push(f)); // registered BEFORE negotiate (buffered)

    await Promise.all([offerer.negotiate({}), answerer.negotiate({})]);

    offerer.send(makeFrame("hello-webrtc", { mimeType: "audio/pcm", sequence: 7, final: true }));
    await flush();

    expect(received).toHaveLength(1);
    const got = received[0]!;
    expect(frameText(got)).toBe("hello-webrtc");
    expect(got.mimeType).toBe("audio/pcm");
    expect(got.sequence).toBe(7);
    expect(got.final).toBe(true);

    // Stats reflect the webrtc kind + the counts on each side.
    expect(offerer.stats().kind).toBe("webrtc");
    expect(offerer.stats().framesSent).toBe(1);
    expect(answerer.stats().framesReceived).toBe(1);

    offerer.close();
    answerer.close();
  });

  it("receives a frame the data channel hands over as a Blob (binaryType \"blob\")", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({ peer: rig.offerPeer, signaling: rig.offerSignaling });
    const answerer = new RealtimeWebRtcTransport({ peer: rig.answerPeer, signaling: rig.answerSignaling, role: "answerer" });
    const received: OmegaRealtimeMediaFrame[] = [];
    answerer.onReceive((f) => received.push(f));
    await Promise.all([offerer.negotiate({}), answerer.negotiate({})]);

    const offerChannel = rig.getOfferChannel()!;
    offerChannel.peer = undefined; // keep the wire bytes; this test delivers them itself
    offerer.send(makeFrame("blob-over-webrtc", { mimeType: "audio/pcm", sequence: 9 }));
    rig.getAnswerChannel()!.emit("message", { data: new Blob([offerChannel.sent[0]!]) });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(frameText(received[0]!)).toBe("blob-over-webrtc");
    expect(received[0]).toMatchObject({ mimeType: "audio/pcm", sequence: 9 });
    offerer.close();
    answerer.close();
  });

  it("is bidirectional — answerer->offerer frames arrive too", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({ peer: rig.offerPeer, signaling: rig.offerSignaling });
    const answerer = new RealtimeWebRtcTransport({ peer: rig.answerPeer, signaling: rig.answerSignaling, role: "answerer" });

    const atOfferer: string[] = [];
    offerer.onReceive((f) => atOfferer.push(frameText(f)));

    await Promise.all([offerer.negotiate({}), answerer.negotiate({})]);

    answerer.send(makeFrame("from-answerer"));
    await flush();

    expect(atOfferer).toEqual(["from-answerer"]);
    offerer.close();
    answerer.close();
  });
});

// ---------------------------------------------------------------------------
// 3. negotiate-before-send guard (fail-closed)
// ---------------------------------------------------------------------------

describe("RealtimeWebRtcTransport — fail-closed guards", () => {
  it("send() throws before negotiate()", () => {
    const peer = new FakePeer("X");
    const signaling: WebRtcSignaling = {
      sendLocalDescription: () => {},
      waitForRemoteDescription: () => new Promise(() => {}), // never resolves
    };
    const t = createWebRtcRealtimeTransport({ peer, signaling });
    expect(() => t.send(makeFrame("nope"))).toThrow(/negotiate\(\) must be called before send/);
  });

  it("send() throws after close()", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({ peer: rig.offerPeer, signaling: rig.offerSignaling });
    const answerer = new RealtimeWebRtcTransport({ peer: rig.answerPeer, signaling: rig.answerSignaling, role: "answerer" });
    await Promise.all([offerer.negotiate({}), answerer.negotiate({})]);
    offerer.close();
    expect(() => offerer.send(makeFrame("after-close"))).toThrow(/closed; cannot send/);
    answerer.close();
  });
});

// ---------------------------------------------------------------------------
// 4. ICE / connection failure surfaces (negative; no hang)
// ---------------------------------------------------------------------------

describe("RealtimeWebRtcTransport — connection failure surfaces", () => {
  it("negotiate rejects when the connection fails before the channel opens", async () => {
    const peer = new FakePeer("FAIL");
    // Offerer signaling: deliver an answer, but the channel never opens; we trip ICE failure.
    const signaling: WebRtcSignaling = {
      sendLocalDescription: () => {},
      waitForRemoteDescription: () =>
        Promise.resolve<RtcSessionDescriptionLike>({ type: "answer", sdp: "v=0;answer" }),
    };
    const t = new RealtimeWebRtcTransport({ peer, signaling, role: "offerer" });

    const failures: string[] = [];
    t.onConnectionFailure((s) => failures.push(s));

    const negotiatePromise = t.negotiate({});
    // Drive ICE failure after the offer/answer exchange, before the channel opens.
    await flush();
    peer.setConnectionState("failed");

    await expect(negotiatePromise).rejects.toThrow(/failed before data channel opened|ICE\/connection failed/);
    expect(t.hasConnectionFailed).toBe(true);
    expect(failures).toContain("failed");
  });

  it("send() throws after a connection failure (no silent drop)", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({ peer: rig.offerPeer, signaling: rig.offerSignaling });
    const answerer = new RealtimeWebRtcTransport({ peer: rig.answerPeer, signaling: rig.answerSignaling, role: "answerer" });
    await Promise.all([offerer.negotiate({}), answerer.negotiate({})]);

    rig.offerPeer.setConnectionState("failed");
    expect(offerer.hasConnectionFailed).toBe(true);
    expect(() => offerer.send(makeFrame("x"))).toThrow(/connection failed; cannot send/);

    offerer.close();
    answerer.close();
  });

  it("negotiate rejects fast if the connection already failed (does not hang)", async () => {
    const peer = new FakePeer("PREFAIL");
    peer.setConnectionState("failed"); // fail BEFORE negotiate
    const signaling: WebRtcSignaling = {
      sendLocalDescription: () => {},
      waitForRemoteDescription: () => new Promise(() => {}), // would hang if not guarded
    };
    const t = new RealtimeWebRtcTransport({ peer, signaling });
    await expect(t.negotiate({})).rejects.toThrow(/connection failed before negotiate/);
  });
});

// ---------------------------------------------------------------------------
// 5. interrupt() barge-in
// ---------------------------------------------------------------------------

describe("RealtimeWebRtcTransport — interrupt / barge-in", () => {
  it("sets the inspectable flag and emits a barge-in control frame to the peer", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({ peer: rig.offerPeer, signaling: rig.offerSignaling });
    const answerer = new RealtimeWebRtcTransport({ peer: rig.answerPeer, signaling: rig.answerSignaling, role: "answerer" });

    const received: OmegaRealtimeMediaFrame[] = [];
    answerer.onReceive((f) => received.push(f));
    await Promise.all([offerer.negotiate({}), answerer.negotiate({})]);

    expect(offerer.wasInterrupted).toBe(false);
    offerer.interrupt();
    expect(offerer.wasInterrupted).toBe(true);
    await flush();

    const control = received.find((f) => f.mimeType === "application/omega-interrupt");
    expect(control).toBeDefined();
    expect(control!.final).toBe(true);
    expect(control!.data.length).toBe(0);

    offerer.close();
    answerer.close();
  });

  it("interrupt() before negotiate sets the flag and never throws (no channel yet)", () => {
    const peer = new FakePeer("I");
    const signaling: WebRtcSignaling = {
      sendLocalDescription: () => {},
      waitForRemoteDescription: () => new Promise(() => {}),
    };
    const t = new RealtimeWebRtcTransport({ peer, signaling });
    expect(() => t.interrupt()).not.toThrow();
    expect(t.wasInterrupted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. close() idempotent + releases the peer
// ---------------------------------------------------------------------------

describe("RealtimeWebRtcTransport — close", () => {
  it("close() is idempotent and releases the peer connection", async () => {
    const rig = buildHandshakeRig();
    const offerer = new RealtimeWebRtcTransport({ peer: rig.offerPeer, signaling: rig.offerSignaling });
    const answerer = new RealtimeWebRtcTransport({ peer: rig.answerPeer, signaling: rig.answerSignaling, role: "answerer" });
    await Promise.all([offerer.negotiate({}), answerer.negotiate({})]);

    offerer.close();
    expect(rig.offerPeer.closed).toBe(true);
    expect(() => offerer.close()).not.toThrow(); // idempotent
    answerer.close();
  });
});

// ---------------------------------------------------------------------------
// 7. ICE trickle relay (icecandidate -> signaling.sendIceCandidate)
// ---------------------------------------------------------------------------

describe("RealtimeWebRtcTransport — ICE trickle relay", () => {
  it("forwards local ICE candidates to signaling.sendIceCandidate; ignores null", () => {
    const peer = new FakePeer("ICE");
    const relayed: RtcIceCandidateLike[] = [];
    const signaling: WebRtcSignaling = {
      sendLocalDescription: () => {},
      waitForRemoteDescription: () => new Promise(() => {}),
      sendIceCandidate: (c) => relayed.push(c),
    };
    // Construction wires the icecandidate listener.
    new RealtimeWebRtcTransport({ peer, signaling });
    peer.fireIceCandidate({ candidate: "candidate:1 1 UDP ...", sdpMLineIndex: 0 });
    peer.fireIceCandidate(null); // end-of-candidates — must NOT relay
    expect(relayed).toHaveLength(1);
    expect(relayed[0]!.candidate).toContain("candidate:1");
  });
});

// ---------------------------------------------------------------------------
// 8. Determinism: identical inputs -> identical outcomes across runs
// ---------------------------------------------------------------------------

describe("RealtimeWebRtcTransport — determinism", () => {
  it("produces identical session answers + delivered payloads across repeated runs", async () => {
    async function run(): Promise<{ answer: Record<string, unknown>; payload: string }> {
      const rig = buildHandshakeRig();
      const offerer = new RealtimeWebRtcTransport({
        peer: rig.offerPeer,
        signaling: rig.offerSignaling,
        channelLabel: "det",
      });
      const answerer = new RealtimeWebRtcTransport({
        peer: rig.answerPeer,
        signaling: rig.answerSignaling,
        role: "answerer",
        channelLabel: "det",
      });
      const got: string[] = [];
      answerer.onReceive((f) => got.push(frameText(f)));
      const [session] = await Promise.all([offerer.negotiate({ seed: 1 }), answerer.negotiate({})]);
      offerer.send(makeFrame("deterministic", { sequence: 3 }));
      await flush();
      offerer.close();
      answerer.close();
      // Strip the echo'd offer (it's the same input both runs) and keep stable fields.
      return {
        answer: {
          protocol: session.answer["protocol"],
          role: session.answer["role"],
          remoteSdpType: session.answer["remoteSdpType"],
          sessionId: session.sessionId,
        },
        payload: got.join("|"),
      };
    }

    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(a.payload).toBe("deterministic");
    expect(a.answer["sessionId"]).toBe("omega-rt-webrtc-offerer-det");
  });
});

// Keep `vi` import meaningful even if unused in a given run.
void vi;

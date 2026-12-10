/**
 * Omega Realtime Transport Connector  (protocol: omega-realtime-transport/v0)
 *
 * This module defines the PLUGGABLE MEDIA-PLANE PORT that Omega's governed agent layer
 * consumes — transport-agnostic. Any media plane (loopback, WebSocket, or a future
 * WebRTC/SIP byte-mover) implements `OmegaRealtimeTransport` and slots in behind the
 * same governed session layer.
 *
 * WHAT SHIPS HERE
 * ---------------
 *  - `OmegaRealtimeTransport`      — the connector port (interface every driver implements)
 *  - `OmegaRealtimeTransportStats` — latency/jitter/dropped stats shape (fed to the latency governor)
 *  - `OmegaRealtimeMediaFrame`     — the canonical per-frame envelope the port exchanges
 *  - `LoopbackRealtimeTransport`   — reference impl composing `createRealtimeLoopbackChannelPair`
 *  - `WebSocketRealtimeTransport`  — reference impl composing `createWebSocketDuplexChannel`
 *  - `describeRealtimeTransport`   — returns a `RealtimeTransportDescriptor` for any `kind`
 *  - `OMEGA_REALTIME_TRANSPORT_PROTOCOL` — the /vN constant
 *
 * HONEST SEAM STATEMENT
 * ---------------------
 * A concrete WebRTC or SIP byte-mover is NOT included and NOT claimed to exist.
 * The port + reference implementations ship; a future WebRTC/SIP driver implements
 * `OmegaRealtimeTransport` and injects itself via `createCustomRealtimeTransport` —
 * that is the documented seam. See "WEBRTC / SIP DRIVER SEAM" comment below.
 *
 * DEFAULT-OFF
 * -----------
 * Nothing in the Omega runtime constructs a transport connector automatically.
 * Callers opt in explicitly by constructing `LoopbackRealtimeTransport`,
 * `WebSocketRealtimeTransport`, or a custom driver and passing it to the
 * governed session layer.
 */

import type { RealtimeTransportDescriptor, RealtimeTransportProtocol } from "./realtime.js";
import {
  createRealtimeLoopbackChannelPair,
  createWebSocketDuplexChannel,
} from "./realtime-duplex-transport.js";
import type { RealtimeDuplexChannel, WebSocketLike } from "./realtime-duplex-transport.js";
import { createId } from "./id.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN protocol constant — bump when the port shape changes in a breaking way. */
export const OMEGA_REALTIME_TRANSPORT_PROTOCOL = "omega-realtime-transport/v0" as const;

// ---------------------------------------------------------------------------
// Canonical frame envelope
// ---------------------------------------------------------------------------

/** The media frame the connector port exchanges in both directions. */
export interface OmegaRealtimeMediaFrame {
  /** Frame data — raw audio/video bytes or an encoded payload. */
  readonly data: Uint8Array;
  /**
   * MIME type hint (e.g. "audio/pcm", "audio/opus", "video/vp8").
   * Undefined means the driver and consumer agree out-of-band.
   */
  readonly mimeType?: string;
  /** Wall-clock timestamp at the point the frame was captured or generated (ms since epoch). */
  readonly timestampMs?: number;
  /** Sequence number for loss detection. */
  readonly sequence?: number;
  /** True when this is the final frame of a logical segment (e.g. end of a speech turn). */
  readonly final?: boolean;
}

// ---------------------------------------------------------------------------
// Stats shape — fed to the latency governor
// ---------------------------------------------------------------------------

/** Latency / quality stats reported by a transport connector. */
export interface OmegaRealtimeTransportStats {
  /** Round-trip or one-way latency in milliseconds, if measurable by this transport. */
  readonly latencyMs: number;
  /** Jitter in milliseconds (deviation from mean inter-arrival time). */
  readonly jitterMs: number;
  /** Fraction of frames/packets dropped in the last measurement window [0, 1]. */
  readonly droppedFraction: number;
  /** Total frames sent since the transport was constructed. */
  readonly framesSent: number;
  /** Total frames received since the transport was constructed. */
  readonly framesReceived: number;
  /** Transport kind that produced these stats. */
  readonly kind: OmegaRealtimeTransportKind;
}

// ---------------------------------------------------------------------------
// Transport kind
// ---------------------------------------------------------------------------

/**
 * The media-plane kind. Maps to `RealtimeTransportProtocol` from `realtime.ts`
 * but restricted to the set of kinds the connector port can represent today.
 *
 * - loopback  : in-process pair (no network, for testing and local two-agent)
 * - websocket : WebSocket-based transport (browser or Node)
 * - webrtc    : SEAM — port defined, byte-mover injected by caller (not shipped)
 * - sip       : SEAM — port defined, byte-mover injected by caller (not shipped)
 * - pstn      : SEAM — port defined, byte-mover injected by caller (not shipped)
 * - custom    : any caller-supplied driver
 */
export type OmegaRealtimeTransportKind =
  | "loopback"
  | "websocket"
  | "webrtc"
  | "sip"
  | "pstn"
  | "custom";

// ---------------------------------------------------------------------------
// Negotiate result
// ---------------------------------------------------------------------------

/**
 * Result returned by `OmegaRealtimeTransport.negotiate()`.
 * Carries the session identity and any transport-specific answer payload.
 */
export interface OmegaRealtimeTransportSession {
  /** Unique session identifier. */
  readonly sessionId: string;
  /** Transport kind that created this session. */
  readonly kind: OmegaRealtimeTransportKind;
  /**
   * The transport's answer to the local offer — for WebRTC this would be an SDP
   * answer; for loopback/WebSocket it is a structured acknowledgement.
   */
  readonly answer: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// THE PORT — OmegaRealtimeTransport
// ---------------------------------------------------------------------------

/**
 * The common media-transport CONNECTOR PORT.
 *
 * Every media plane — loopback, WebSocket, and future real WebRTC/SIP drivers —
 * implements this interface. Omega's governed agent layer consumes ONLY this port
 * and is therefore transport-agnostic: swapping transports is a single substitution.
 *
 * Contract
 * --------
 *  1. `negotiate(localOffer)` must be called before `send` or `onReceive`.
 *  2. `send` MUST be a no-op (or throw) after `close` is called.
 *  3. `interrupt` propagates a barge-in signal without closing the session.
 *  4. `stats` returns the current snapshot; latencyMs/jitterMs may be 0 for
 *     loopback where network measurement is meaningless.
 *  5. `close` is idempotent — calling it twice must not throw.
 */
export interface OmegaRealtimeTransport {
  /** Which media-plane kind this driver implements. */
  readonly kind: OmegaRealtimeTransportKind;

  /**
   * Negotiate a session with the remote media plane.
   *
   * @param localOffer  An opaque descriptor of local capabilities. For WebRTC
   *   this is an SDP offer; for loopback/WebSocket it can be any record or `{}`.
   * @returns A session descriptor that identifies the negotiated connection.
   */
  negotiate(localOffer: Record<string, unknown>): Promise<OmegaRealtimeTransportSession>;

  /**
   * Send a media frame to the remote end.
   * Throws if called before `negotiate` or after `close`.
   */
  send(frame: OmegaRealtimeMediaFrame): Promise<void> | void;

  /**
   * Register a handler for frames arriving from the remote end.
   * Must be called before or immediately after `negotiate`.
   * Multiple handlers may be registered; all are called in registration order.
   */
  onReceive(handler: (frame: OmegaRealtimeMediaFrame) => void): void;

  /**
   * Signal a barge-in / interruption without closing the session.
   * The governed layer calls this when the turn-detection logic fires an interruption;
   * the transport may surface it to the remote participant (e.g. mute outbound,
   * send an SIP re-INVITE, or a WebSocket interrupt message).
   */
  interrupt(): void;

  /**
   * Close the transport. Idempotent. Releases the underlying duplex channel.
   * After close, `send` must be a no-op or throw.
   */
  close(): void;

  /**
   * Return a current snapshot of transport-level quality stats.
   * The latency governor reads `latencyMs` and `jitterMs` from this snapshot
   * to compute per-turn SLO decisions.
   */
  stats(): OmegaRealtimeTransportStats;
}

// ---------------------------------------------------------------------------
// describeRealtimeTransport
// ---------------------------------------------------------------------------

/**
 * Return a `RealtimeTransportDescriptor` for the given connector kind.
 *
 * The descriptor carries human-readable metadata and the capability flags used
 * by the session layer to select or log the active transport. Descriptors for
 * webrtc/sip/pstn declare their slots exist but note that the byte-mover must
 * be injected by the caller — they are HONEST about the seam.
 */
export function describeRealtimeTransport(kind: OmegaRealtimeTransportKind): RealtimeTransportDescriptor {
  const protocol: RealtimeTransportProtocol = kindToProtocol(kind);
  switch (kind) {
    case "loopback":
      return {
        id: `omega-transport-loopback`,
        name: "Omega Loopback Transport",
        provider: "omega",
        runtimes: ["server"],
        protocols: [protocol],
        capabilities: {
          audio: true,
          video: false,
          text: true,
          data: true,
          duplex: true,
          browserClient: false,
          serverWorkers: true,
          telephony: false,
          recording: true,
          ingress: true,
          egress: true,
          handoff: false,
          interruptionSignals: true,
        },
      };
    case "websocket":
      return {
        id: `omega-transport-websocket`,
        name: "Omega WebSocket Transport",
        provider: "omega",
        runtimes: ["browser", "server"],
        protocols: [protocol],
        capabilities: {
          audio: true,
          video: false,
          text: true,
          data: true,
          duplex: true,
          browserClient: true,
          serverWorkers: true,
          telephony: false,
          recording: true,
          ingress: true,
          egress: true,
          handoff: false,
          interruptionSignals: true,
        },
      };
    case "webrtc":
      return {
        id: `omega-transport-webrtc`,
        name: "Omega WebRTC Transport (seam — driver injection required)",
        provider: "omega",
        runtimes: ["browser", "mobile", "server"],
        protocols: [protocol],
        capabilities: {
          audio: true,
          video: true,
          text: false,
          data: true,
          duplex: true,
          browserClient: true,
          serverWorkers: true,
          telephony: false,
          recording: true,
          ingress: true,
          egress: true,
          handoff: true,
          interruptionSignals: true,
        },
        metadata: {
          seam: true,
          note: "WebRTC byte-mover not shipped. Implement OmegaRealtimeTransport and pass it via createCustomRealtimeTransport().",
        },
      };
    case "sip":
      return {
        id: `omega-transport-sip`,
        name: "Omega SIP Transport (seam — driver injection required)",
        provider: "omega",
        runtimes: ["server", "telephony"],
        protocols: [protocol],
        capabilities: {
          audio: true,
          video: false,
          text: false,
          data: false,
          duplex: true,
          browserClient: false,
          serverWorkers: true,
          telephony: true,
          recording: true,
          ingress: true,
          egress: true,
          handoff: true,
          interruptionSignals: true,
        },
        metadata: {
          seam: true,
          note: "SIP byte-mover not shipped. Implement OmegaRealtimeTransport and pass it via createCustomRealtimeTransport().",
        },
      };
    case "pstn":
      return {
        id: `omega-transport-pstn`,
        name: "Omega PSTN Transport (seam — driver injection required)",
        provider: "omega",
        runtimes: ["server", "telephony"],
        protocols: [protocol],
        capabilities: {
          audio: true,
          video: false,
          text: false,
          data: false,
          duplex: true,
          browserClient: false,
          serverWorkers: true,
          telephony: true,
          recording: true,
          ingress: true,
          egress: false,
          handoff: false,
          interruptionSignals: true,
        },
        metadata: {
          seam: true,
          note: "PSTN byte-mover not shipped. Implement OmegaRealtimeTransport and pass it via createCustomRealtimeTransport().",
        },
      };
    case "custom":
      return {
        id: `omega-transport-custom`,
        name: "Omega Custom Transport",
        provider: "omega",
        runtimes: ["browser", "mobile", "server", "telephony", "embedded", "custom"],
        protocols: ["custom"],
        capabilities: {
          audio: true,
          video: true,
          text: true,
          data: true,
          duplex: true,
          browserClient: true,
          serverWorkers: true,
          telephony: true,
          recording: true,
          ingress: true,
          egress: true,
          handoff: true,
          interruptionSignals: true,
        },
      };
  }
}

function kindToProtocol(kind: OmegaRealtimeTransportKind): RealtimeTransportProtocol {
  switch (kind) {
    case "loopback":
      return "data-channel";
    case "websocket":
      return "websocket";
    case "webrtc":
      return "webrtc";
    case "sip":
      return "sip";
    case "pstn":
      return "pstn";
    case "custom":
      return "custom";
  }
}

// ---------------------------------------------------------------------------
// Internal: shared stats accumulator
// ---------------------------------------------------------------------------

class TransportStatsAccumulator {
  private _framesSent = 0;
  private _framesReceived = 0;
  // Loopback/WS don't have real RTT; we track synthetic send→receive latency
  // via timestamp deltas when available, otherwise report 0.
  private _latencySum = 0;
  private _latencySamples = 0;
  private _jitterSum = 0;
  private _jitterSamples = 0;
  private _prevInterArrivalMs: number | undefined;
  private _prevArrivalMs: number | undefined;

  recordSent(): void {
    this._framesSent++;
  }

  recordReceived(frame: OmegaRealtimeMediaFrame): void {
    this._framesReceived++;
    const now = Date.now();
    if (frame.timestampMs !== undefined) {
      const oneWay = now - frame.timestampMs;
      if (oneWay >= 0) {
        this._latencySum += oneWay;
        this._latencySamples++;
      }
    }
    if (this._prevArrivalMs !== undefined) {
      const interArrival = now - this._prevArrivalMs;
      if (this._prevInterArrivalMs !== undefined) {
        const delta = Math.abs(interArrival - this._prevInterArrivalMs);
        this._jitterSum += delta;
        this._jitterSamples++;
      }
      this._prevInterArrivalMs = interArrival;
    }
    this._prevArrivalMs = now;
  }

  snapshot(kind: OmegaRealtimeTransportKind): OmegaRealtimeTransportStats {
    return {
      kind,
      latencyMs: this._latencySamples > 0 ? this._latencySum / this._latencySamples : 0,
      jitterMs: this._jitterSamples > 0 ? this._jitterSum / this._jitterSamples : 0,
      droppedFraction: 0, // loopback/WS don't drop; a real network driver would report this
      framesSent: this._framesSent,
      framesReceived: this._framesReceived,
    };
  }
}

// ---------------------------------------------------------------------------
// Shared base: channel-backed transport
// ---------------------------------------------------------------------------

abstract class ChannelBackedTransport implements OmegaRealtimeTransport {
  abstract readonly kind: OmegaRealtimeTransportKind;

  protected readonly channel: RealtimeDuplexChannel;
  protected readonly accumulator = new TransportStatsAccumulator();
  protected readonly receiveHandlers: Array<(frame: OmegaRealtimeMediaFrame) => void> = [];
  protected negotiated = false;
  protected closed = false;
  protected interrupted = false;

  constructor(channel: RealtimeDuplexChannel) {
    this.channel = channel;
    // Wire inbound bytes → frame deserialization → handlers.
    this.channel.onMessage((data) => {
      if (this.closed) return;
      const frame = deserializeFrame(data);
      if (frame !== undefined) {
        this.accumulator.recordReceived(frame);
        for (const handler of [...this.receiveHandlers]) {
          handler(frame);
        }
      }
    });
  }

  negotiate(localOffer: Record<string, unknown>): Promise<OmegaRealtimeTransportSession> {
    if (this.closed) {
      return Promise.reject(new Error(`${this.kind} transport is closed; cannot negotiate.`));
    }
    this.negotiated = true;
    const sessionId = createId(`omega-rt-${this.kind}`);
    const session: OmegaRealtimeTransportSession = {
      sessionId,
      kind: this.kind,
      answer: {
        protocol: OMEGA_REALTIME_TRANSPORT_PROTOCOL,
        kind: this.kind,
        echo: localOffer,
      },
    };
    return Promise.resolve(session);
  }

  send(frame: OmegaRealtimeMediaFrame): void {
    if (this.closed) {
      throw new Error(`${this.kind} transport is closed; cannot send.`);
    }
    if (!this.negotiated) {
      throw new Error(`${this.kind} transport: negotiate() must be called before send().`);
    }
    const bytes = serializeFrame(frame);
    this.accumulator.recordSent();
    void this.channel.send(bytes);
  }

  onReceive(handler: (frame: OmegaRealtimeMediaFrame) => void): void {
    this.receiveHandlers.push(handler);
  }

  interrupt(): void {
    // Signal the barge-in. The channel itself doesn't have a control path for
    // loopback/WS; we mark the interrupt flag so callers can inspect it and
    // the governed layer can act (e.g. call session.interrupt()).
    this.interrupted = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.channel.close?.();
  }

  stats(): OmegaRealtimeTransportStats {
    return this.accumulator.snapshot(this.kind);
  }
}

// ---------------------------------------------------------------------------
// Frame serialization (compact binary envelope)
// ---------------------------------------------------------------------------
//
// Layout (all little-endian):
//   [0..3]   uint32  sequence (0 if absent)
//   [4..11]  float64 timestampMs (0 if absent)
//   [12]     uint8   flags  bit0=final bit1=hasSequence bit2=hasTimestamp bit3=hasMimeType
//   [13..14] uint16  mimeType length  (0 if no mimeType)
//   [15..]   bytes   mimeType (UTF-8)
//   [..]     bytes   data payload
//
// This is a minimal, self-describing envelope — no external deps.

const HEADER_BASE = 15; // bytes before mimeType

function serializeFrame(frame: OmegaRealtimeMediaFrame): Uint8Array {
  const encoder = new TextEncoder();
  const mimeBytes = frame.mimeType !== undefined ? encoder.encode(frame.mimeType) : new Uint8Array(0);
  const total = HEADER_BASE + mimeBytes.length + frame.data.length;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);

  const hasSeq = frame.sequence !== undefined;
  const hasTs = frame.timestampMs !== undefined;
  const hasMime = frame.mimeType !== undefined;

  view.setUint32(0, hasSeq ? (frame.sequence ?? 0) : 0, true);
  view.setFloat64(4, hasTs ? (frame.timestampMs ?? 0) : 0, true);
  const flags =
    (frame.final === true ? 0x01 : 0) |
    (hasSeq ? 0x02 : 0) |
    (hasTs ? 0x04 : 0) |
    (hasMime ? 0x08 : 0);
  view.setUint8(12, flags);
  view.setUint16(13, mimeBytes.length, true);

  let offset = HEADER_BASE;
  if (mimeBytes.length > 0) {
    buf.set(mimeBytes, offset);
    offset += mimeBytes.length;
  }
  buf.set(frame.data, offset);
  return buf;
}

function deserializeFrame(raw: Uint8Array): OmegaRealtimeMediaFrame | undefined {
  if (raw.length < HEADER_BASE) return undefined;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const flags = view.getUint8(12);
  const hasSeq = (flags & 0x02) !== 0;
  const hasTs = (flags & 0x04) !== 0;
  const hasMime = (flags & 0x08) !== 0;
  const final = (flags & 0x01) !== 0;
  const seq = view.getUint32(0, true);
  const tsMs = view.getFloat64(4, true);
  const mimeLen = view.getUint16(13, true);

  let offset = HEADER_BASE;
  if (raw.length < offset + mimeLen) return undefined;

  let mimeType: string | undefined;
  if (hasMime && mimeLen > 0) {
    const decoder = new TextDecoder();
    mimeType = decoder.decode(raw.slice(offset, offset + mimeLen));
    offset += mimeLen;
  } else {
    offset += mimeLen;
  }

  const data = raw.slice(offset);

  // Build exactly — exactOptionalPropertyTypes: only include defined optionals.
  if (hasSeq && hasTs && mimeType !== undefined) {
    return { data, sequence: seq, timestampMs: tsMs, mimeType, final };
  }
  if (hasSeq && hasTs) {
    return { data, sequence: seq, timestampMs: tsMs, final };
  }
  if (hasSeq && mimeType !== undefined) {
    return { data, sequence: seq, mimeType, final };
  }
  if (hasTs && mimeType !== undefined) {
    return { data, timestampMs: tsMs, mimeType, final };
  }
  if (hasSeq) {
    return { data, sequence: seq, final };
  }
  if (hasTs) {
    return { data, timestampMs: tsMs, final };
  }
  if (mimeType !== undefined) {
    return { data, mimeType, final };
  }
  return { data, final };
}

// ---------------------------------------------------------------------------
// LoopbackRealtimeTransport
// ---------------------------------------------------------------------------

/**
 * Reference implementation composing `createRealtimeLoopbackChannelPair`.
 *
 * Two `LoopbackRealtimeTransport` instances wired to each other's channels form a
 * complete bidirectional in-process media path — no network, no dependencies. Use
 * `createLoopbackRealtimeTransportPair()` to get a pre-wired pair.
 *
 * This is NOT a stub — it moves bytes via the existing loopback channel pair and
 * the frame envelope. The governed agent layer can run against it identically to
 * any other transport.
 */
export class LoopbackRealtimeTransport extends ChannelBackedTransport {
  readonly kind = "loopback" as const;

  constructor(channel: RealtimeDuplexChannel) {
    super(channel);
  }
}

/**
 * Create a pre-wired pair of `LoopbackRealtimeTransport` instances.
 * Frames sent on `a` arrive on `b` and vice-versa — a genuine in-process
 * bidirectional media path composing `createRealtimeLoopbackChannelPair`.
 */
export function createLoopbackRealtimeTransportPair(): readonly [LoopbackRealtimeTransport, LoopbackRealtimeTransport] {
  const [channelA, channelB] = createRealtimeLoopbackChannelPair();
  return [new LoopbackRealtimeTransport(channelA), new LoopbackRealtimeTransport(channelB)];
}

// ---------------------------------------------------------------------------
// WebSocketRealtimeTransport
// ---------------------------------------------------------------------------

/**
 * Reference implementation composing `createWebSocketDuplexChannel`.
 *
 * Wraps any `WebSocketLike` (browser `WebSocket`, Node ≥20 global `WebSocket`,
 * or a `ws`-style emitter) into an `OmegaRealtimeTransport`. The WebSocket
 * itself is injected — this keeps the transport dependency-free and testable
 * with a mock WS.
 *
 * NOTE: This is a real transport over an actual WebSocket connection. It is NOT
 * a substitute for WebRTC or SIP — see `WEBRTC / SIP DRIVER SEAM` below for how
 * a real WebRTC/SIP driver slots in.
 */
export class WebSocketRealtimeTransport extends ChannelBackedTransport {
  readonly kind = "websocket" as const;

  constructor(ws: WebSocketLike) {
    super(createWebSocketDuplexChannel(ws));
  }
}

// ---------------------------------------------------------------------------
// WEBRTC / SIP DRIVER SEAM
// ---------------------------------------------------------------------------
//
// A concrete WebRTC or SIP byte-mover is NOT included here and is NOT claimed.
// To slot in a real WebRTC/SIP/PSTN driver:
//
//   1. Implement `OmegaRealtimeTransport` with `kind: "webrtc"` (or "sip"/"pstn").
//   2. In `negotiate(localOffer)`, exchange SDP/SIP offers with the remote end.
//   3. In `send(frame)`, write frames to your peer-connection track or SIP RTP pipe.
//   4. In `onReceive(handler)`, register on the incoming media track.
//   5. Pass your instance to `createCustomRealtimeTransport` (no-op wrapper below)
//      to document the injection point.
//
// The governed agent layer calls the same `negotiate/send/onReceive/interrupt/close/stats`
// interface regardless of kind — the media plane is fully pluggable.
//
// Example future driver stub (NOT implemented, NOT shipped):
//
//   class WebRTCRealtimeTransport implements OmegaRealtimeTransport {
//     readonly kind = "webrtc" as const;
//     constructor(private readonly pc: RTCPeerConnection) {}
//     negotiate(offer) { /* exchange SDP */ }
//     send(frame)      { /* write to DataChannel or MediaStreamTrack */ }
//     onReceive(h)     { /* subscribe to incoming track frames */ }
//     interrupt()      { /* signal barge-in via DataChannel message */ }
//     close()          { this.pc.close(); }
//     stats()          { /* read RTCStatsReport */ }
//   }

/**
 * Injection point for a custom or WebRTC/SIP driver.
 * Returns the driver unchanged — this function exists to mark the seam clearly
 * and to give callers a single place to inject transport implementations.
 *
 * @example
 * ```ts
 * const transport = createCustomRealtimeTransport(new MyWebRTCDriver(pc));
 * const session = await transport.negotiate({ sdpOffer: localSdp });
 * ```
 */
export function createCustomRealtimeTransport(driver: OmegaRealtimeTransport): OmegaRealtimeTransport {
  return driver;
}

// ---------------------------------------------------------------------------
// Agent-layer port accessor
// ---------------------------------------------------------------------------

/**
 * The governed agent layer calls this to bind a transport to a session-level
 * send/receive loop. The agent layer is transport-agnostic: the same code runs
 * over loopback, WebSocket, or any injected WebRTC/SIP driver.
 *
 * Returns a typed handle the agent layer holds — exposes only what the governed
 * layer needs without leaking implementation details.
 */
export interface OmegaAgentTransportBinding {
  /** The transport kind, for logging and tracing. */
  readonly kind: OmegaRealtimeTransportKind;
  /** The negotiated session descriptor. */
  readonly session: OmegaRealtimeTransportSession;
  /** The descriptor (for session metadata). */
  readonly descriptor: RealtimeTransportDescriptor;
  /** Send a frame from the agent to the remote end. */
  send(frame: OmegaRealtimeMediaFrame): void;
  /** Signal a barge-in interruption. */
  interrupt(): void;
  /** Current transport quality stats. */
  stats(): OmegaRealtimeTransportStats;
  /** Close the transport. */
  close(): void;
}

/**
 * Negotiate a transport and return a governed binding the agent layer uses.
 * This is the single call the agent/session layer makes to activate a transport —
 * it is transport-agnostic: the same call works for loopback, WS, or any injected
 * WebRTC/SIP driver.
 */
export async function bindRealtimeTransport(
  transport: OmegaRealtimeTransport,
  options: {
    readonly localOffer?: Record<string, unknown>;
    readonly onReceive: (frame: OmegaRealtimeMediaFrame) => void;
  }
): Promise<OmegaAgentTransportBinding> {
  const localOffer = options.localOffer ?? {};
  transport.onReceive(options.onReceive);
  const session = await transport.negotiate(localOffer);
  const descriptor = describeRealtimeTransport(transport.kind);
  return {
    kind: transport.kind,
    session,
    descriptor,
    send: (frame) => transport.send(frame),
    interrupt: () => transport.interrupt(),
    stats: () => transport.stats(),
    close: () => transport.close(),
  };
}

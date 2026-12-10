/**
 * Omega Realtime WebRTC Transport  (protocol: omega-realtime-webrtc-transport/v0)
 *
 * A REAL WebRTC media-plane driver implementing the `OmegaRealtimeTransport` port
 * (from `realtime-transport.ts`). Until now the media plane shipped only loopback +
 * WebSocket reference drivers; WebRTC was a documented SEAM. This module closes that
 * gap with a working WebRTC transport whose protocol logic — SDP offer/answer
 * negotiation, reliable data-channel open, frame send/receive, ICE/connection-state
 * fail-closed handling, and barge-in interrupt — is fully implemented and falsifiably
 * testable WITHOUT any native dependency or live network.
 *
 * WHAT SHIPS HERE
 * ---------------
 *  - `RtcPeerLike`               — a minimal STRUCTURAL peer-connection interface (only the
 *                                  methods this transport actually uses). No lib.dom, no
 *                                  `wrtc`/`werift` native dep — the peer connection is INJECTED.
 *  - `RtcDataChannelLike`        — the structural data-channel surface this transport uses.
 *  - `RtcSessionDescriptionLike` — the structural SDP offer/answer shape.
 *  - `RealtimeWebRtcTransport`   — the `OmegaRealtimeTransport` driver (kind: "webrtc").
 *  - `createWebRtcRealtimeTransport` — constructor helper that documents the injection seam.
 *  - `OMEGA_REALTIME_WEBRTC_TRANSPORT_PROTOCOL` — the /vN constant.
 *
 * COMPOSITION — NOT REIMPLEMENTATION
 * ----------------------------------
 * The canonical per-frame envelope (serialize/deserialize) and the channel-backed
 * send/receive/stats/close machinery live in `realtime-transport.ts` and are NOT
 * duplicated here. This driver adapts the WebRTC data channel into the existing
 * `WebSocketLike` shape and DELEGATES the byte/frame plane to a composed
 * `WebSocketRealtimeTransport`. This module owns ONLY the WebRTC-specific control
 * plane: SDP negotiation, data-channel lifecycle, and ICE/connection-state handling.
 *
 * DEFAULT-OFF / GOVERNED
 * ----------------------
 * Nothing in the Omega runtime constructs this transport automatically. Callers opt in
 * by injecting an `RtcPeerLike` (a real `RTCPeerConnection` in production, a deterministic
 * in-memory fake in tests) and constructing `RealtimeWebRtcTransport`. The transport is
 * fail-closed: `send` throws before a successful `negotiate`, and an ICE/connection
 * failure rejects/aborts rather than hanging.
 *
 * HONEST RESIDUAL
 * ---------------
 * A full LIVE call needs a real `RTCPeerConnection` plus STUN/TURN servers (infra) and
 * a signaling channel to relay the SDP offer/answer between peers. That is deployment
 * infrastructure, not protocol logic. This module proves the PROTOCOL LOGIC against the
 * standard peer-connection interface; the in-memory fake exercises every branch the real
 * `RTCPeerConnection` drives. Audio/video MEDIA TRACKS (vs the data-channel byte plane)
 * are out of scope for this slice — the data channel carries the canonical frame envelope.
 */

import { WebSocketRealtimeTransport } from "./realtime-transport.js";
import type {
  OmegaRealtimeTransport,
  OmegaRealtimeMediaFrame,
  OmegaRealtimeTransportSession,
  OmegaRealtimeTransportStats,
} from "./realtime-transport.js";
import type { WebSocketLike } from "./realtime-duplex-transport.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** /vN protocol constant — bump when the WebRTC driver shape changes in a breaking way. */
export const OMEGA_REALTIME_WEBRTC_TRANSPORT_PROTOCOL = "omega-realtime-webrtc-transport/v0" as const;

// ---------------------------------------------------------------------------
// Structural WebRTC interfaces — only the surface this transport uses.
// These are intentionally a STRICT SUBSET of the real lib.dom RTC* types so that a
// genuine `RTCPeerConnection` is assignable to `RtcPeerLike` at the call site, while
// tests can inject a tiny in-memory fake. No native dep, no lib.dom import.
// ---------------------------------------------------------------------------

/** A structural SDP description (offer or answer). Mirrors `RTCSessionDescriptionInit`. */
export interface RtcSessionDescriptionLike {
  readonly type: "offer" | "answer" | "pranswer" | "rollback";
  readonly sdp?: string;
}

/** A structural ICE candidate. Mirrors `RTCIceCandidateInit`. */
export interface RtcIceCandidateLike {
  readonly candidate?: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
}

/** The structural data-channel surface this transport uses. Mirrors `RTCDataChannel`. */
export interface RtcDataChannelLike {
  /** Channel label (informational). */
  readonly label?: string;
  /** "connecting" | "open" | "closing" | "closed" — the standard readyState values. */
  readonly readyState?: string;
  /** Send a binary or string payload on the channel. */
  send(data: Uint8Array | ArrayBuffer | string): void;
  /** Subscribe to channel events. We use "open", "message", "close", and "error". */
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  /** Close the channel. */
  close?(): void;
}

/** Config passed to `createDataChannel`. Mirrors the subset of `RTCDataChannelInit` we set. */
export interface RtcDataChannelInitLike {
  /** Reliable ordered delivery — true for Omega's media-control frame channel. */
  readonly ordered?: boolean;
}

/**
 * A minimal STRUCTURAL peer-connection interface — only the methods this transport
 * calls. A real `RTCPeerConnection` satisfies this; tests inject an in-memory fake.
 *
 * NOTE: lib.dom's `addEventListener` is more general; we declare only the event
 * names we subscribe to so the fake stays tiny and the contract is explicit.
 */
export interface RtcPeerLike {
  /** Create an SDP offer (caller / initiator path). */
  createOffer(): Promise<RtcSessionDescriptionLike>;
  /** Create an SDP answer (callee / responder path). */
  createAnswer(): Promise<RtcSessionDescriptionLike>;
  /** Apply the local description (offer or answer). */
  setLocalDescription(description: RtcSessionDescriptionLike): Promise<void>;
  /** Apply the remote description (the peer's offer or answer). */
  setRemoteDescription(description: RtcSessionDescriptionLike): Promise<void>;
  /** Open a data channel (initiator path). */
  createDataChannel(label: string, init?: RtcDataChannelInitLike): RtcDataChannelLike;
  /** Subscribe to peer-connection events used for negotiation + liveness. */
  addEventListener(type: "icecandidate", listener: (event: { candidate: RtcIceCandidateLike | null }) => void): void;
  addEventListener(type: "datachannel", listener: (event: { channel: RtcDataChannelLike }) => void): void;
  addEventListener(type: "connectionstatechange", listener: () => void): void;
  /** Current aggregate connection state, read in the state handler. */
  readonly connectionState?: string;
  /** Close the peer connection (releases the underlying transport). */
  close(): void;
}

// ---------------------------------------------------------------------------
// Role + signaling
// ---------------------------------------------------------------------------

/**
 * Which side of the SDP handshake this transport drives.
 *  - "offerer"  : creates the data channel + SDP offer, consumes the remote answer.
 *  - "answerer" : consumes the remote offer, produces an SDP answer, accepts the
 *                 remote-opened data channel via the "datachannel" event.
 */
export type WebRtcRole = "offerer" | "answerer";

/**
 * The signaling hooks the transport uses to exchange SDP with the remote peer.
 * Signaling is OUT OF BAND (the WebRTC spec leaves it to the application) — Omega
 * injects it so the transport stays decoupled from any specific signaling server.
 *
 * For an OFFERER: `sendLocalDescription(offer)` is called with the local offer, and
 *   the transport awaits `waitForRemoteDescription()` to resolve with the answer.
 * For an ANSWERER: the local offer is read via `waitForRemoteDescription()` (the peer's
 *   offer) and the produced answer is handed back via `sendLocalDescription(answer)`.
 */
export interface WebRtcSignaling {
  /** Relay this end's local SDP (offer if offerer, answer if answerer) to the remote. */
  sendLocalDescription(description: RtcSessionDescriptionLike): void | Promise<void>;
  /** Resolve with the remote SDP (the answer for an offerer, the offer for an answerer). */
  waitForRemoteDescription(): Promise<RtcSessionDescriptionLike>;
  /** Optionally relay a local ICE candidate to the remote (trickle ICE). */
  sendIceCandidate?(candidate: RtcIceCandidateLike): void;
}

/** Options for constructing a `RealtimeWebRtcTransport`. */
export interface WebRtcRealtimeTransportOptions {
  /** The injected peer connection (real `RTCPeerConnection` or a fake). */
  readonly peer: RtcPeerLike;
  /** The signaling relay used to exchange SDP with the remote peer. */
  readonly signaling: WebRtcSignaling;
  /** This end's role in the handshake. Default "offerer". */
  readonly role?: WebRtcRole;
  /** Data-channel label. Default "omega-media". */
  readonly channelLabel?: string;
  /**
   * Max time (ms) to wait for the data channel to reach "open" during negotiate.
   * 0 disables the timeout. Default 0 (deterministic: rely on connection-state +
   * channel events rather than wall-clock; callers wire a real timer if desired).
   */
  readonly openTimeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Adapter: RtcDataChannelLike -> WebSocketLike
// ---------------------------------------------------------------------------

/**
 * Adapt an `RtcDataChannelLike` into the `WebSocketLike` shape that
 * `WebSocketRealtimeTransport` (and `createWebSocketDuplexChannel`) consume. This is how
 * we COMPOSE the canonical frame envelope + channel-backed machinery instead of
 * reimplementing it: the WebRTC data channel becomes the wire under the existing
 * WebSocket driver.
 */
function dataChannelAsWebSocket(channel: RtcDataChannelLike): WebSocketLike {
  return {
    send: (data: Uint8Array | ArrayBuffer | string) => channel.send(data),
    // WebSocketRealtimeTransport prefers addEventListener("message", ...) — wire it.
    addEventListener: (_type: "message", listener: (event: { data: unknown }) => void) => {
      channel.addEventListener("message", listener);
    },
    close: () => channel.close?.(),
  };
}

// ---------------------------------------------------------------------------
// RealtimeWebRtcTransport
// ---------------------------------------------------------------------------

/**
 * A real WebRTC `OmegaRealtimeTransport` driver.
 *
 * Contract (inherited from the port):
 *  1. `negotiate(localOffer)` MUST be called before `send`/`onReceive` move frames.
 *     It runs the SDP offer/answer exchange and opens a reliable data channel.
 *  2. `send` throws before negotiate and after close (fail-closed).
 *  3. `interrupt` signals barge-in over the data channel without closing the session.
 *  4. ICE / connection failure surfaces as a rejected `negotiate` or a fired
 *     connection-failure callback — never a silent hang.
 *  5. `close` is idempotent.
 */
export class RealtimeWebRtcTransport implements OmegaRealtimeTransport {
  readonly kind = "webrtc" as const;

  private readonly peer: RtcPeerLike;
  private readonly signaling: WebRtcSignaling;
  private readonly role: WebRtcRole;
  private readonly channelLabel: string;
  private readonly openTimeoutMs: number;

  /** The composed channel-backed transport that owns the frame envelope + stats. */
  private inner: WebSocketRealtimeTransport | undefined;
  /** Handlers registered before the data channel exists are buffered then re-applied. */
  private readonly pendingReceiveHandlers: Array<(frame: OmegaRealtimeMediaFrame) => void> = [];
  /** Callbacks fired when the connection transitions to a failed/closed state. */
  private readonly connectionFailureHandlers: Array<(state: string) => void> = [];

  private channel: RtcDataChannelLike | undefined;
  private negotiated = false;
  private closed = false;
  private interrupted = false;
  private connectionFailed = false;
  private session: OmegaRealtimeTransportSession | undefined;

  constructor(options: WebRtcRealtimeTransportOptions) {
    this.peer = options.peer;
    this.signaling = options.signaling;
    this.role = options.role ?? "offerer";
    this.channelLabel = options.channelLabel ?? "omega-media";
    this.openTimeoutMs = options.openTimeoutMs ?? 0;

    // Liveness: surface ICE/connection failure as a fail-closed signal (never a hang).
    this.peer.addEventListener("connectionstatechange", () => {
      const state = this.peer.connectionState ?? "unknown";
      if (state === "failed" || state === "disconnected" || state === "closed") {
        this.connectionFailed = true;
        for (const handler of [...this.connectionFailureHandlers]) {
          handler(state);
        }
      }
    });

    // Trickle ICE relay (optional): forward local candidates to the signaling plane.
    this.peer.addEventListener("icecandidate", (event) => {
      if (event.candidate !== null && this.signaling.sendIceCandidate !== undefined) {
        this.signaling.sendIceCandidate(event.candidate);
      }
    });
  }

  /**
   * Run the SDP offer/answer exchange and open a reliable data channel.
   *
   * Offerer: createDataChannel -> createOffer -> setLocalDescription(offer) ->
   *   signaling.sendLocalDescription(offer) -> waitForRemoteDescription() (answer) ->
   *   setRemoteDescription(answer).
   * Answerer: waitForRemoteDescription() (offer) -> setRemoteDescription(offer) ->
   *   accept remote data channel via "datachannel" -> createAnswer ->
   *   setLocalDescription(answer) -> signaling.sendLocalDescription(answer).
   *
   * Returns once the data channel is open (or rejects on connection failure / timeout).
   */
  async negotiate(localOffer: Record<string, unknown>): Promise<OmegaRealtimeTransportSession> {
    if (this.closed) {
      throw new Error("webrtc transport is closed; cannot negotiate.");
    }
    // Detect a peer that was ALREADY in a terminal state before our listener attached
    // (the state change fired before construction) — fail-closed, never hang.
    const initialState = this.peer.connectionState ?? "new";
    if (initialState === "failed" || initialState === "disconnected" || initialState === "closed") {
      this.connectionFailed = true;
    }
    if (this.connectionFailed) {
      throw new Error("webrtc transport: connection failed before negotiate.");
    }
    if (this.negotiated && this.session !== undefined) {
      return this.session;
    }

    let remoteDescription: RtcSessionDescriptionLike;

    if (this.role === "offerer") {
      // Initiator path: open the channel up front, then exchange SDP.
      const channel = this.peer.createDataChannel(this.channelLabel, { ordered: true });
      // `channelOpen` may reject (ICE failure) BEFORE we reach `await channelOpen`
      // below — e.g. while parked at an earlier SDP await. Guard it so an early
      // rejection is never an orphaned (unhandled) promise; the authoritative
      // failure surface is `assertLive()` + `await channelOpen`.
      const channelOpen = guarded(this.attachChannel(channel));

      const offer = await this.peer.createOffer();
      await this.peer.setLocalDescription(offer);
      await this.signaling.sendLocalDescription(offer);

      remoteDescription = await this.signaling.waitForRemoteDescription();
      this.assertLive();
      await this.peer.setRemoteDescription(remoteDescription);

      await channelOpen;
    } else {
      // Responder path: accept the remote-opened channel via the "datachannel" event.
      const channelOpen = guarded(this.attachRemoteChannel());

      const offer = await this.signaling.waitForRemoteDescription();
      this.assertLive();
      await this.peer.setRemoteDescription(offer);

      remoteDescription = offer;

      const answer = await this.peer.createAnswer();
      await this.peer.setLocalDescription(answer);
      await this.signaling.sendLocalDescription(answer);

      await channelOpen;
    }

    this.assertLive();
    this.negotiated = true;

    const sessionId = `omega-rt-webrtc-${this.role}-${this.channelLabel}`;
    const session: OmegaRealtimeTransportSession = {
      sessionId,
      kind: this.kind,
      answer: {
        protocol: OMEGA_REALTIME_WEBRTC_TRANSPORT_PROTOCOL,
        kind: this.kind,
        role: this.role,
        remoteSdpType: remoteDescription.type,
        echo: localOffer,
      },
    };
    this.session = session;
    return session;
  }

  /** Throw if the connection has failed or the transport is closed. */
  private assertLive(): void {
    if (this.closed) {
      throw new Error("webrtc transport is closed; negotiate aborted.");
    }
    if (this.connectionFailed) {
      throw new Error("webrtc transport: ICE/connection failed during negotiate.");
    }
  }

  /**
   * Wire an offerer-created channel: resolve when it reaches "open", reject on
   * channel error / connection failure / timeout. Fail-closed — never hangs silently.
   */
  private attachChannel(channel: RtcDataChannelLike): Promise<void> {
    this.bindChannel(channel);
    return this.waitForOpen(channel);
  }

  /**
   * Answerer path: wait for the remote peer to open the channel via "datachannel",
   * then wire it and resolve when it opens.
   */
  private attachRemoteChannel(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onFailure = (state: string): void => {
        if (settled) return;
        settled = true;
        reject(new Error(`webrtc transport: connection ${state} before data channel opened.`));
      };
      this.connectionFailureHandlers.push(onFailure);

      this.peer.addEventListener("datachannel", (event) => {
        const channel = event.channel;
        this.bindChannel(channel);
        this.waitForOpen(channel).then(
          () => {
            if (settled) return;
            settled = true;
            resolve();
          },
          (err: unknown) => {
            if (settled) return;
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        );
      });
    });
  }

  /**
   * Bind a data channel as the wire under a composed `WebSocketRealtimeTransport`,
   * and re-apply any receive handlers registered before the channel existed.
   */
  private bindChannel(channel: RtcDataChannelLike): void {
    this.channel = channel;
    // COMPOSE: the data channel becomes the WebSocketLike wire under the existing
    // channel-backed transport. Frame serialization + stats live there, not here.
    const inner = new WebSocketRealtimeTransport(dataChannelAsWebSocket(channel));
    this.inner = inner;
    // Flip the composed transport's internal "negotiated" gate so its fail-closed
    // send() guard is satisfied. The WebRTC SDP handshake is THIS transport's
    // negotiation; the inner transport's loopback-style negotiate() is only used to
    // open its send path over the now-bound wire (its returned session is discarded).
    void inner.negotiate({});
    for (const handler of this.pendingReceiveHandlers) {
      inner.onReceive(handler);
    }
    this.pendingReceiveHandlers.length = 0;
  }

  /** Resolve when the channel reaches "open"; reject on error/failure/timeout. */
  private waitForOpen(channel: RtcDataChannelLike): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let onFailure: ((state: string) => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        // Deregister the connection-failure handler so a LATER failure (e.g. a normal
        // teardown after this promise already settled) can't reject an orphaned promise.
        if (onFailure !== undefined) {
          this.removeConnectionFailureHandler(onFailure);
        }
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        fn();
      };

      // Already open (a fast/eager fake or a reused channel).
      if (channel.readyState === "open") {
        finish(resolve);
        return;
      }

      channel.addEventListener("open", () => finish(resolve));
      channel.addEventListener("error", (event: unknown) =>
        finish(() => reject(toError(event, "webrtc data channel error")))
      );
      channel.addEventListener("close", () =>
        finish(() => reject(new Error("webrtc data channel closed before open.")))
      );

      onFailure = (state: string): void =>
        finish(() => reject(new Error(`webrtc transport: connection ${state} before data channel opened.`)));
      this.connectionFailureHandlers.push(onFailure);

      if (this.connectionFailed) {
        finish(() => reject(new Error("webrtc transport: connection already failed.")));
        return;
      }

      if (this.openTimeoutMs > 0) {
        timer = setTimeout(() => {
          finish(() => reject(new Error(`webrtc transport: data channel open timed out after ${this.openTimeoutMs}ms.`)));
        }, this.openTimeoutMs);
        // Don't keep the event loop alive solely for this guard.
        (timer as unknown as { unref?: () => void }).unref?.();
      }
    });
  }

  /** Remove a previously-registered connection-failure handler (used on settle). */
  private removeConnectionFailureHandler(handler: (state: string) => void): void {
    const idx = this.connectionFailureHandlers.indexOf(handler);
    if (idx >= 0) {
      this.connectionFailureHandlers.splice(idx, 1);
    }
  }

  /** Serialize a frame onto the data channel. Fail-closed before negotiate / after close. */
  send(frame: OmegaRealtimeMediaFrame): void {
    if (this.closed) {
      throw new Error("webrtc transport is closed; cannot send.");
    }
    if (!this.negotiated || this.inner === undefined) {
      throw new Error("webrtc transport: negotiate() must be called before send().");
    }
    if (this.connectionFailed) {
      throw new Error("webrtc transport: connection failed; cannot send.");
    }
    // DELEGATE to the composed transport — uses the canonical frame envelope.
    this.inner.send(frame);
  }

  /**
   * Register an inbound-frame handler. If called before the channel exists (e.g. before
   * negotiate), the handler is buffered and re-applied once the channel binds.
   */
  onReceive(handler: (frame: OmegaRealtimeMediaFrame) => void): void {
    if (this.inner !== undefined) {
      this.inner.onReceive(handler);
    } else {
      this.pendingReceiveHandlers.push(handler);
    }
  }

  /**
   * Signal a barge-in / interruption without closing the session. We mark the flag
   * (inspectable by the governed layer) and, when the channel is live, emit a control
   * frame (final, empty payload, mimeType "application/omega-interrupt") so the remote
   * end can react. Sending is best-effort and never throws.
   */
  interrupt(): void {
    this.interrupted = true;
    if (this.negotiated && !this.closed && !this.connectionFailed && this.inner !== undefined) {
      try {
        this.inner.send({
          data: new Uint8Array(0),
          mimeType: "application/omega-interrupt",
          final: true,
        });
      } catch {
        // Best-effort barge-in; never throw from interrupt().
      }
    }
  }

  /** Whether a barge-in has been signaled (inspectable for the governed layer / tests). */
  get wasInterrupted(): boolean {
    return this.interrupted;
  }

  /** Whether an ICE/connection failure has been observed. */
  get hasConnectionFailed(): boolean {
    return this.connectionFailed;
  }

  /**
   * Register a callback fired when the connection transitions to a failed/closed state.
   * The governed session layer wires this to tear down / re-negotiate. Fail-closed
   * liveness signal — complements the rejected `negotiate`.
   */
  onConnectionFailure(handler: (state: string) => void): void {
    this.connectionFailureHandlers.push(handler);
    if (this.connectionFailed) {
      handler(this.peer.connectionState ?? "failed");
    }
  }

  /** Current transport quality stats (delegated to the composed transport). */
  stats(): OmegaRealtimeTransportStats {
    if (this.inner !== undefined) {
      const inner = this.inner.stats();
      // Re-label the kind to "webrtc" — the composed transport reports "websocket".
      return { ...inner, kind: this.kind };
    }
    return {
      kind: this.kind,
      latencyMs: 0,
      jitterMs: 0,
      droppedFraction: 0,
      framesSent: 0,
      framesReceived: 0,
    };
  }

  /** Close the transport. Idempotent — releases the channel + peer connection. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.inner?.close();
    this.channel?.close?.();
    this.peer.close();
  }
}

// ---------------------------------------------------------------------------
// Constructor helper — documents the injection seam.
// ---------------------------------------------------------------------------

/**
 * Construct a `RealtimeWebRtcTransport` from an injected peer connection + signaling.
 *
 * In production, pass a real `RTCPeerConnection` (browser or a Node `wrtc`/`werift`
 * peer) and a signaling relay backed by your signaling server. In tests, pass an
 * in-memory fake — the protocol logic is identical.
 *
 * @example
 * ```ts
 * const transport = createWebRtcRealtimeTransport({ peer, signaling, role: "offerer" });
 * const session = await transport.negotiate({ codecs: ["opus"] });
 * transport.send({ data: pcmBytes, mimeType: "audio/pcm", final: false });
 * ```
 */
export function createWebRtcRealtimeTransport(
  options: WebRtcRealtimeTransportOptions
): RealtimeWebRtcTransport {
  return new RealtimeWebRtcTransport(options);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Attach an immediate no-op rejection handler to a promise so an EARLY rejection
 * (before the main `await` reaches it) is never reported as an unhandled rejection,
 * while still returning a promise that rejects for the eventual awaiter. The returned
 * promise is the original — the no-op `.catch` is a side branch that satisfies the
 * runtime's "is this rejection observed?" check without swallowing it for the awaiter.
 */
function guarded<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {
    /* observed; the real consumer re-awaits the same rejection */
  });
  return promise;
}

function toError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  if (value && typeof value === "object" && "error" in value) {
    const inner = (value as { error: unknown }).error;
    if (inner instanceof Error) return inner;
  }
  if (typeof value === "string" && value.length > 0) return new Error(value);
  return new Error(fallback);
}

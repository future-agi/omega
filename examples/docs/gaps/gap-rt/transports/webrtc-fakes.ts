/**
 * Two in-memory WebRTC peers and a signaling relay, for the WebRTC transport tests.
 *
 * `createFakePeerPair()` returns an offerer peer, an answerer peer and the signaling each side uses.
 * The peers implement the part of `RTCPeerConnection` the transport calls (`RtcPeerLike`): SDP offer
 * and answer, a data channel the offerer creates and the answerer receives through `datachannel`,
 * and `connectionstatechange`. The channels open when the offerer applies the answer, and a message
 * sent on one arrives on the other on a later task. `fail(state)` moves a peer to a failed state.
 * No native WebRTC library, no network.
 */
import type {
  RtcDataChannelLike,
  RtcPeerLike,
  RtcSessionDescriptionLike,
  WebRtcSignaling
} from "@omega/core";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- one listener type for every event name
type Listener = (event: any) => void;

class FakeChannel implements RtcDataChannelLike {
  readyState = "connecting";
  twin: FakeChannel | undefined;
  private readonly listeners = new Map<string, Listener[]>();
  constructor(readonly label: string) {}
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  open(): void {
    this.readyState = "open";
    this.emit("open");
  }
  send(data: Uint8Array | ArrayBuffer | string): void {
    const copy = typeof data === "string" ? data : new Uint8Array(data instanceof ArrayBuffer ? data : data.slice());
    setTimeout(() => this.twin?.emit("message", { data: copy }), 0);
  }
  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.emit("close");
  }
}

export class FakePeer implements RtcPeerLike {
  connectionState = "new";
  other: FakePeer | undefined;
  localDescription: RtcSessionDescriptionLike | undefined;
  channel: FakeChannel | undefined;
  private readonly listeners = new Map<string, Listener[]>();
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  private emit(type: string, event?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  async createOffer(): Promise<RtcSessionDescriptionLike> {
    return { type: "offer", sdp: "v=0 offer" };
  }
  async createAnswer(): Promise<RtcSessionDescriptionLike> {
    return { type: "answer", sdp: "v=0 answer" };
  }
  async setLocalDescription(description: RtcSessionDescriptionLike): Promise<void> {
    this.localDescription = description;
  }
  async setRemoteDescription(description: RtcSessionDescriptionLike): Promise<void> {
    const other = this.other;
    if (other === undefined) throw new Error("no remote peer");
    if (description.type === "offer" && other.channel !== undefined) {
      const mirrored = new FakeChannel(other.channel.label);
      mirrored.twin = other.channel;
      other.channel.twin = mirrored;
      this.channel = mirrored;
      this.emit("datachannel", { channel: mirrored });
    }
    if (description.type === "answer") {
      this.connectionState = "connected";
      other.connectionState = "connected";
      this.channel?.open();
      other.channel?.open();
    }
  }
  createDataChannel(label: string): RtcDataChannelLike {
    this.channel = new FakeChannel(label);
    return this.channel;
  }
  fail(state: "failed" | "disconnected" | "closed" = "failed"): void {
    this.connectionState = state;
    this.emit("connectionstatechange");
  }
  close(): void {
    // Like RTCPeerConnection.close(): the state changes, and no event fires.
    this.channel?.close();
    this.connectionState = "closed";
  }
}

/** A signaling relay: each side's local description resolves the other side's wait. */
function relay(): { offerer: WebRtcSignaling; answerer: WebRtcSignaling } {
  let toAnswerer: (d: RtcSessionDescriptionLike) => void = () => {};
  let toOfferer: (d: RtcSessionDescriptionLike) => void = () => {};
  const offerForAnswerer = new Promise<RtcSessionDescriptionLike>((resolve) => (toAnswerer = resolve));
  const answerForOfferer = new Promise<RtcSessionDescriptionLike>((resolve) => (toOfferer = resolve));
  return {
    offerer: { sendLocalDescription: (d) => toAnswerer(d), waitForRemoteDescription: () => answerForOfferer },
    answerer: { sendLocalDescription: (d) => toOfferer(d), waitForRemoteDescription: () => offerForAnswerer }
  };
}

export function createFakePeerPair() {
  const offerer = new FakePeer();
  const answerer = new FakePeer();
  offerer.other = answerer;
  answerer.other = offerer;
  return { offerer, answerer, signaling: relay() };
}

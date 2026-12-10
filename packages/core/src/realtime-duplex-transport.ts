import type {
  RealtimeRoomDataChannelPublishOptions,
  RealtimeRoomLike,
  RealtimeRoomLocalParticipantLike
} from "./realtime.js";

/**
 * Concrete realtime media-transport DRIVERS.
 *
 * The realtime layer (`realtime.ts`) defines the control plane — `OmegaRealtimeSession`,
 * `RealtimeRoomDataChannelAdapter`, turn detection, interrupt/barge-in, and transport *descriptors*
 * for webrtc/sip/pstn/data-channel — but it shipped with no concrete driver that actually moves bytes
 * over a wire (a `RealtimeRoomLike` was only ever supplied by a host SDK object). This module closes
 * that gap with two real, dependency-free drivers:
 *
 *   - `createRealtimeLoopbackChannelPair()` — two in-process duplex channels wired to each other. A
 *     genuine bidirectional media path (no network, no deps), so two local agents can exchange audio
 *     frames in-process and the whole realtime stack is end-to-end testable without a media server.
 *   - `createWebSocketDuplexChannel(ws)` — wraps any WebSocket-like into a duplex channel, turning a
 *     plain WebSocket into a realtime media transport. Works with the Node ≥20 global `WebSocket`, the
 *     browser `WebSocket`, or a `ws`-style emitter — injected, so it stays dependency-free + testable.
 *
 * `createRealtimeDuplexRoom(channel)` adapts either channel into the `RealtimeRoomLike` the existing
 * `RealtimeRoomDataChannelAdapter` consumes — so media frames published by one end arrive as
 * `"dataReceived"` on the other, exactly where the session expects them.
 */

/** A minimal duplex byte channel — the wire a transport runs over. Send bytes; receive bytes. */
export interface RealtimeDuplexChannel {
  send(data: Uint8Array): void | Promise<void>;
  onMessage(listener: (data: Uint8Array) => void): void;
  close?(): void;
}

export interface DuplexRealtimeRoomOptions {
  /** This participant's identity (advertised on outbound frames). */
  readonly localIdentity?: string;
  /** The peer's identity (attached to inbound `dataReceived` events). */
  readonly remoteIdentity?: string;
  /** Default publish topic for outbound data. */
  readonly topic?: string;
}

type RoomListener = (...args: unknown[]) => unknown;

/**
 * A concrete `RealtimeRoomLike` backed by a `RealtimeDuplexChannel`: `publishData` writes to the wire,
 * and inbound wire bytes are re-emitted as the `"dataReceived"` event the data-channel adapter listens
 * for (signature `(payload, participant, kind, topic)`).
 */
export class DuplexRealtimeRoom implements RealtimeRoomLike {
  readonly localParticipant: RealtimeRoomLocalParticipantLike;
  private readonly listeners = new Map<string, Set<RoomListener>>();
  private readonly remoteIdentity: string;
  private readonly topic: string | undefined;
  private closed = false;

  constructor(
    private readonly channel: RealtimeDuplexChannel,
    options: DuplexRealtimeRoomOptions = {}
  ) {
    this.remoteIdentity = options.remoteIdentity ?? "remote";
    this.topic = options.topic;
    this.localParticipant = {
      publishData: (data: Uint8Array, _options?: RealtimeRoomDataChannelPublishOptions) => {
        if (this.closed) {
          throw new Error("DuplexRealtimeRoom is closed");
        }
        return this.channel.send(data);
      }
    };
    this.channel.onMessage((data) => {
      if (this.closed) {
        return;
      }
      this.emit("dataReceived", data, { identity: this.remoteIdentity }, "data", this.topic);
    });
  }

  on(event: string, listener: RoomListener): this {
    const set = this.listeners.get(event) ?? new Set<RoomListener>();
    set.add(listener);
    this.listeners.set(event, set);
    return this;
  }

  off(event: string, listener: RoomListener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  private emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      void listener(...args);
    }
  }

  close(): void {
    this.closed = true;
    this.channel.close?.();
  }
}

/** Adapt a duplex channel into the `RealtimeRoomLike` the realtime data-channel adapter consumes. */
export function createRealtimeDuplexRoom(
  channel: RealtimeDuplexChannel,
  options?: DuplexRealtimeRoomOptions
): DuplexRealtimeRoom {
  return new DuplexRealtimeRoom(channel, options);
}

/**
 * Two in-process duplex channels wired to each other: bytes sent on one arrive on the other. A real
 * bidirectional media path with no network and no dependencies — the dependency-free media driver for
 * local two-agent media + full end-to-end realtime tests. Delivery is on a microtask so it behaves
 * like an async transport (no synchronous re-entrancy into the sender).
 */
export function createRealtimeLoopbackChannelPair(): readonly [RealtimeDuplexChannel, RealtimeDuplexChannel] {
  const aInbound: Array<(data: Uint8Array) => void> = [];
  const bInbound: Array<(data: Uint8Array) => void> = [];
  let open = true;
  const deliver = (targets: ReadonlyArray<(data: Uint8Array) => void>, data: Uint8Array): void => {
    if (!open) {
      return;
    }
    const frame = data.slice(); // copy: the wire owns its bytes, the sender may reuse its buffer
    queueMicrotask(() => {
      for (const listener of [...targets]) {
        listener(frame);
      }
    });
  };
  const a: RealtimeDuplexChannel = {
    send: (data) => deliver(bInbound, data), // A → B
    onMessage: (listener) => void aInbound.push(listener),
    close: () => {
      open = false;
    }
  };
  const b: RealtimeDuplexChannel = {
    send: (data) => deliver(aInbound, data), // B → A
    onMessage: (listener) => void bInbound.push(listener),
    close: () => {
      open = false;
    }
  };
  return [a, b];
}

/** A WebSocket-like: the global/browser `WebSocket` (addEventListener) or a `ws`-style emitter (on). */
export interface WebSocketLike {
  send(data: Uint8Array | ArrayBuffer | string): void;
  addEventListener?(type: "message", listener: (event: { data: unknown }) => void): void;
  on?(event: "message", listener: (data: unknown) => void): void;
  close?(): void;
}

/**
 * Wrap a WebSocket-like into a duplex channel — a real network media transport.
 *
 * Inbound messages are delivered as bytes whatever form the socket hands them over in: `Uint8Array`
 * (and Node `Buffer`), any other typed array or `DataView`, `ArrayBuffer`, an array of buffers, a string
 * (UTF-8), or a `Blob`. A `Blob` is what the browser and Node global `WebSocket` deliver while
 * `binaryType` is `"blob"`, their default; it is read asynchronously, and the messages behind it wait
 * for it, so every message is delivered in the order it arrived. The socket's `binaryType` is never
 * changed; setting it to `"arraybuffer"` yourself only skips the asynchronous read.
 */
export function createWebSocketDuplexChannel(ws: WebSocketLike): RealtimeDuplexChannel {
  const listeners: Array<(data: Uint8Array) => void> = [];
  const emit = (bytes: Uint8Array): void => {
    for (const listener of [...listeners]) {
      listener(bytes);
    }
  };
  // Messages waiting behind a Blob that is still being read, oldest first.
  const queue: Array<Uint8Array | Promise<Uint8Array | undefined>> = [];
  let draining = false;
  const drain = async (): Promise<void> => {
    draining = true;
    while (queue.length > 0) {
      const head = queue[0]!;
      const bytes = head instanceof Uint8Array ? head : await head;
      queue.shift();
      if (!bytes) {
        continue;
      }
      try {
        emit(bytes);
      } catch (error) {
        // A throwing listener is reported the way a socket's own event dispatch reports it, and the
        // frames behind this one are still delivered.
        queueMicrotask(() => {
          throw error;
        });
      }
    }
    draining = false;
  };
  const deliver = (raw: unknown): void => {
    const bytes = toBytes(raw);
    if (bytes) {
      if (queue.length === 0) {
        emit(bytes);
      } else {
        queue.push(bytes);
      }
      return;
    }
    if (isBlobLike(raw)) {
      queue.push(readBlob(raw));
      if (!draining) {
        void drain();
      }
    }
  };
  if (typeof ws.addEventListener === "function") {
    ws.addEventListener("message", (event) => deliver(event.data));
  } else if (typeof ws.on === "function") {
    ws.on("message", (data) => deliver(data));
  }
  return {
    send: (data) => ws.send(data),
    onMessage: (listener) => void listeners.push(listener),
    close: () => ws.close?.()
  };
}

/** The part of a `Blob` the channel reads (structural, so a Blob from any realm or polyfill qualifies). */
interface BlobLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}

function isBlobLike(raw: unknown): raw is BlobLike {
  return typeof raw === "object" && raw !== null && typeof (raw as { arrayBuffer?: unknown }).arrayBuffer === "function";
}

// A socket's Blob is held in memory, so reading it fails only for a broken Blob; that one message is
// skipped rather than holding up every message behind it.
async function readBlob(blob: BlobLike): Promise<Uint8Array | undefined> {
  try {
    return toBytes(await blob.arrayBuffer());
  } catch {
    return undefined;
  }
}

function toBytes(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) {
    return raw;
  }
  // `instanceof` misses an ArrayBuffer from another realm (an iframe, a worker, jsdom); the tag does not.
  if (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === "[object ArrayBuffer]") {
    return new Uint8Array(raw as ArrayBuffer);
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (typeof raw === "string") {
    return new TextEncoder().encode(raw);
  }
  // Node `ws` may deliver a Buffer (a Uint8Array subclass — handled above) or an array of Buffers.
  if (Array.isArray(raw) && raw.every((part) => part instanceof Uint8Array)) {
    const total = raw.reduce((sum, part) => sum + (part as Uint8Array).length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of raw as Uint8Array[]) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
  return undefined;
}

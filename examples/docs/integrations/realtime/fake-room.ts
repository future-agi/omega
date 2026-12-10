/**
 * Stand-ins for a room SDK, for the tests of the realtime rooms page.
 *
 * `FakeRoom` has the shape `createRealtimeRoomDataChannelAdapter` needs from a LiveKit-style `Room`:
 * `localParticipant.publishData(bytes, options)` and `on` / `off`. Its `send` plays a client: it
 * encodes a command as the SDK would deliver it and calls every `dataReceived` listener with the
 * bytes, the sender and the topic. Everything the adapter publishes is decoded into `published`.
 *
 * `FakeClientRoom` is a client participant's side of the same room: `room.connectClient()` returns one.
 *
 * `FakeMicTrack` is a participant's microphone track: `speak(words)` emits one final audio frame
 * whose bytes are the words, which the audio stand-in of speech-fake.ts transcribes back.
 */
import {
  decodeRealtimeDataChannelOutgoingMessage,
  encodeRealtimeDataChannelCommand,
  type RealtimeDataChannelCommand,
  type RealtimeDataChannelOutgoingMessage,
  type RealtimeRoomDataChannelPublishOptions,
  type RealtimeRoomLike
} from "@omega/core";

type Listener = (...args: unknown[]) => unknown;

class Emitter {
  private readonly listeners = new Map<string, Set<Listener>>();
  on(event: string, listener: Listener): this {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return this;
  }
  off(event: string, listener: Listener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
  protected async emit(event: string, ...args: unknown[]): Promise<void> {
    for (const listener of this.listeners.get(event) ?? []) await listener(...args);
  }
}

export class FakeRoom extends Emitter implements RealtimeRoomLike {
  readonly published: RealtimeDataChannelOutgoingMessage[] = [];
  readonly publishOptions: (RealtimeRoomDataChannelPublishOptions | undefined)[] = [];
  private readonly clients = new Set<FakeClientRoom>();
  readonly localParticipant = {
    publishData: async (data: Uint8Array, options?: RealtimeRoomDataChannelPublishOptions) => {
      this.published.push(decodeRealtimeDataChannelOutgoingMessage(data));
      this.publishOptions.push(options);
      for (const client of this.clients) await client.deliver(data, options?.topic);
    }
  };

  /** A client's room, as another participant joins: what it publishes reaches this room, and back. */
  connectClient(identity = "caller"): FakeClientRoom {
    const client = new FakeClientRoom(this, identity);
    this.clients.add(client);
    return client;
  }

  /** Bytes a client published, delivered as the room SDK delivers data: bytes, sender, kind, topic. */
  async receive(data: Uint8Array, from: string, topic: string | undefined) {
    await this.emit("dataReceived", data, { identity: from }, undefined, topic);
  }

  /** Deliver a client's command, as the room SDK delivers data: bytes, sender, kind, topic. */
  async send(command: RealtimeDataChannelCommand, from = "caller", topic: string | undefined = "omega.realtime") {
    await this.emit("dataReceived", encodeRealtimeDataChannelCommand(command), { identity: from }, undefined, topic);
  }

  /** Deliver a command on another event name than `dataReceived`. */
  async sendOn(event: string, command: RealtimeDataChannelCommand, from = "caller", topic = "omega.realtime") {
    await this.emit(event, encodeRealtimeDataChannelCommand(command), { identity: from }, undefined, topic);
  }

  /** Deliver raw bytes, such as a malformed command. */
  async sendRaw(text: string, from = "caller", topic = "omega.realtime") {
    await this.emit("dataReceived", new TextEncoder().encode(text), { identity: from }, undefined, topic);
  }
}

/**
 * A client participant's room, shaped like a LiveKit client `Room`: `localParticipant.publishData`
 * sends to the agent's `FakeRoom`, and `dataReceived` delivers what the agent publishes.
 */
export class FakeClientRoom extends Emitter {
  readonly sentOptions: ({ reliable?: boolean; topic?: string } | undefined)[] = [];
  readonly localParticipant = {
    publishData: async (data: Uint8Array, options?: { reliable?: boolean; topic?: string }) => {
      this.sentOptions.push(options);
      await this.agentRoom.receive(data, this.identity, options?.topic);
    }
  };
  constructor(private readonly agentRoom: FakeRoom, readonly identity: string) {
    super();
  }
  /** Typed as a client SDK types its data listener: payload, participant, kind, topic. */
  override on(event: string, listener: (payload: Uint8Array, participant?: { identity?: string }, kind?: unknown, topic?: string) => void): this {
    return super.on(event, listener as Listener);
  }
  async deliver(data: Uint8Array, topic: string | undefined) {
    await this.emit("dataReceived", data, { identity: "agent" }, undefined, topic);
  }
  /** Data another participant published on the room, as the SDK delivers it to this client. */
  async emitFrom(identity: string, data: Uint8Array, topic: string | undefined) {
    await this.emit("dataReceived", data, { identity }, undefined, topic);
  }
}

export class FakeMicTrack extends Emitter {
  readonly kind = "audio" as const;
  readonly mimeType = "audio/pcm";
  private sequence = 0;
  constructor(readonly id: string, readonly participantIdentity: string) {
    super();
  }
  async speak(words: string, final = true) {
    this.sequence += 1;
    const frame = { data: new TextEncoder().encode(words), sequence: this.sequence, durationMs: 20, final };
    await this.emit("frame", frame);
  }
}

/**
 * A room SDK's media track that emits under any event name: `fire(event, ...args)` awaits every
 * listener, so a test can emit frames and end events on the names a binding listens to.
 */
export class FakeSdkTrack extends Emitter {
  readonly kind?: "audio" | "video";
  constructor(readonly id: string, kind?: "audio" | "video") {
    super();
    if (kind !== undefined) this.kind = kind;
  }
  fire(event: string, ...args: unknown[]): Promise<void> {
    return this.emit(event, ...args);
  }
}

/** A browser-style track: listeners through `addEventListener` and `removeEventListener`, no `on`. */
export class FakeDomTrack {
  readonly kind = "audio" as const;
  readonly label = "Built-in microphone";
  readonly readyState = "live";
  readonly enabled = true;
  readonly muted = false;
  readonly settings = { sampleRate: 48_000, channelCount: 1 };
  private readonly target = new Emitter();
  constructor(readonly id: string) {}
  addEventListener(event: string, listener: Listener): void {
    this.target.on(event, listener);
  }
  removeEventListener(event: string, listener: Listener): void {
    this.target.off(event, listener);
  }
  listenerCount(event: string): number {
    return this.target.listenerCount(event);
  }
  fire(event: string, ...args: unknown[]): Promise<void> {
    return (this.target as unknown as { emit(event: string, ...args: unknown[]): Promise<void> }).emit(event, ...args);
  }
}

/** The UTF-8 bytes of some words: the audio stand-in speech-fake.ts transcribes back. */
export function words(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** One line per published message: kind, the command it answers, and the event or error. */
export function describePublished(message: RealtimeDataChannelOutgoingMessage): string {
  const detail = message.event?.kind ?? (message.error !== undefined ? String(message.error.code) : "");
  return [message.kind, message.requestId ?? "", detail].filter((part) => part !== "").join(" ");
}

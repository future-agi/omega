/**
 * A stand-in for a LiveKit server and LiveKit's Node SDK (`@livekit/rtc-node`), for the LiveKit
 * page's keyless test and output block.
 *
 * `StandInLiveKitServer` checks tokens as a server does (signed with the API secret, issued by the
 * API key, a grant to join the room and publish data) and routes data between the rooms connected
 * to it. `newRoom()` returns a room with the parts of rtc-node's `Room` the example uses:
 * `connect(url, token, options)`, which sets `localParticipant` (undefined before, as in rtc-node),
 * `disconnect()`, and `on` / `off` for `dataReceived`.
 *
 * Like rtc-node, `publishData` reads only `destination_identities` and ignores the camelCase
 * `destinationIdentities`; with neither, the data reaches every other participant in the room.
 * Data is delivered as rtc-node delivers it: payload, sender, kind, topic.
 *
 * Audio, for the voice example: `standInRtc` stands in for the parts of rtc-node the audio binding
 * takes (`AudioSource`, `AudioFrame`, `LocalAudioTrack`, `AudioStream` and the enums). A track a
 * participant publishes is subscribed by every room connected with `autoSubscribe: true`: listed in
 * its `remoteParticipants` when it was already published at connect, announced with
 * `trackSubscribed` when it is published later, and the publisher's room hears `localTrackSubscribed`.
 * Each frame captured into the source reaches every `AudioStream` on the track, downmixed and
 * resampled to the stream's rate. After a source's audio has played (`waitForPlayout`), the stand-in
 * sends one second of silence, as rtc-node keeps delivering decoded, near-silent frames when a
 * source goes quiet.
 */
import { EventEmitter } from "node:events";
import { createHmac } from "node:crypto";
import type { Room } from "@livekit/rtc-node";
import { resamplePcm16, toMonoPcm16, type LiveKitAudioSdk } from "@omega/realtime-room-provider";

type DataListener = (payload: Uint8Array, participant?: { identity: string }, kind?: unknown, topic?: string) => unknown;
type PublishOptions = { reliable?: boolean; topic?: string; destination_identities?: string[] };

export class StandInLiveKitServer {
  private readonly rooms = new Map<string, Set<StandInRoom>>();
  private readonly tracks = new Map<string, { identity: string; track: StandInLocalAudioTrack }[]>();
  constructor(readonly url = "ws://livekit.test", readonly apiKey = "devkey", readonly apiSecret = "secret") {}

  /** A new, unconnected room, typed as rtc-node's `Room` for the code under test. */
  readonly newRoom = (): Room => new StandInRoom(this) as unknown as Room;

  /** The identity and room a token admits, or an error a server would give. */
  admit(url: string, token: string): { identity: string; room: string } {
    if (url !== this.url) throw new Error(`no LiveKit server at ${url}`);
    const [header, body, signature] = token.split(".");
    const expected = createHmac("sha256", this.apiSecret).update(`${header}.${body}`).digest("base64url");
    if (body === undefined || signature !== expected) throw new Error("token signature is invalid");
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
      iss?: string;
      sub?: string;
      video?: { room?: string; roomJoin?: boolean; canPublishData?: boolean };
    };
    if (claims.iss !== this.apiKey) throw new Error("token was not issued by this server's API key");
    if (claims.video?.roomJoin !== true || claims.video.canPublishData !== true || claims.video.room === undefined) {
      throw new Error("token cannot join the room and publish data");
    }
    return { identity: claims.sub ?? "", room: claims.video.room };
  }

  join(name: string, room: StandInRoom): void {
    if (!this.rooms.has(name)) this.rooms.set(name, new Set());
    this.rooms.get(name)!.add(room);
    for (const { identity, track } of this.tracks.get(name) ?? []) {
      room.subscribe(identity, track, false);
      this.publisher(name, identity)?.emitEvent("localTrackSubscribed", track);
    }
  }

  leave(name: string, room: StandInRoom): void {
    this.rooms.get(name)?.delete(room);
  }

  /** A participant published an audio track: every other room subscribes to it. */
  publish(name: string, identity: string, track: StandInLocalAudioTrack): void {
    if (!this.tracks.has(name)) this.tracks.set(name, []);
    this.tracks.get(name)!.push({ identity, track });
    for (const room of this.rooms.get(name) ?? []) {
      if (room.localParticipant === undefined || room.localParticipant.identity === identity) continue;
      if (room.subscribe(identity, track, true)) this.publisher(name, identity)?.emitEvent("localTrackSubscribed", track);
    }
  }

  unpublish(name: string, sid: string): void {
    this.tracks.set(name, (this.tracks.get(name) ?? []).filter((entry) => entry.track.sid !== sid));
    for (const room of this.rooms.get(name) ?? []) room.unsubscribe(sid);
  }

  private publisher(name: string, identity: string): StandInRoom | undefined {
    return [...(this.rooms.get(name) ?? [])].find((room) => room.localParticipant?.identity === identity);
  }

  async route(name: string, from: string, data: Uint8Array, options: PublishOptions): Promise<void> {
    const to = options.destination_identities;
    for (const room of this.rooms.get(name) ?? []) {
      const identity = room.localParticipant?.identity;
      if (identity === undefined || identity === from) continue;
      if (to !== undefined && to.length > 0 && !to.includes(identity)) continue;
      await room.deliver(data, from, options.topic);
    }
  }
}

type Listener = (...args: unknown[]) => void;
type RemoteParticipant = {
  identity: string;
  sid: string;
  trackPublications: Map<string, { sid: string; track: StandInRemoteTrack }>;
};

export class StandInRoom {
  localParticipant?: {
    identity: string;
    publishData(data: Uint8Array, options: PublishOptions): Promise<void>;
    publishTrack(track: StandInLocalAudioTrack, options: object): Promise<{ sid: string }>;
    unpublishTrack(sid: string, stopOnUnpublish?: boolean): Promise<void>;
  } | undefined;
  readonly remoteParticipants = new Map<string, RemoteParticipant>();
  private readonly listeners = new Set<DataListener>();
  private readonly events = new EventEmitter();
  private name?: string;
  private autoSubscribe = false;
  constructor(private readonly server: StandInLiveKitServer) {}

  async connect(url: string, token: string, options?: { autoSubscribe?: boolean }): Promise<void> {
    const { identity, room } = this.server.admit(url, token);
    this.name = room;
    this.autoSubscribe = options?.autoSubscribe === true;
    this.localParticipant = {
      identity,
      publishData: (data, publishOptions) => this.server.route(room, identity, data, publishOptions),
      publishTrack: async (track) => {
        this.server.publish(room, identity, track);
        return { sid: track.sid };
      },
      unpublishTrack: async (sid) => this.server.unpublish(room, sid)
    };
    this.server.join(room, this);
  }

  async disconnect(): Promise<void> {
    if (this.name !== undefined) this.server.leave(this.name, this);
    this.localParticipant = undefined;
  }

  on(event: string, listener: (...args: never[]) => unknown): this {
    if (event === "dataReceived") this.listeners.add(listener as DataListener);
    else this.events.on(event, listener as Listener);
    return this;
  }

  once(event: string, listener: (...args: never[]) => unknown): this {
    this.events.once(event, listener as Listener);
    return this;
  }

  off(event: string, listener: (...args: never[]) => unknown): this {
    if (event === "dataReceived") this.listeners.delete(listener as DataListener);
    else this.events.off(event, listener as Listener);
    return this;
  }

  listenerCount(event: string): number {
    return event === "dataReceived" ? this.listeners.size : this.events.listenerCount(event);
  }

  async deliver(data: Uint8Array, from: string, topic: string | undefined): Promise<void> {
    for (const listener of this.listeners) await listener(data, { identity: from }, undefined, topic);
  }

  emitEvent(event: string, ...args: unknown[]): void {
    this.events.emit(event, ...args);
  }

  /** Subscribe to another participant's track, as autoSubscribe does. Returns whether it did. */
  subscribe(identity: string, track: StandInLocalAudioTrack, announce: boolean): boolean {
    if (!this.autoSubscribe) return false;
    let participant = this.remoteParticipants.get(identity);
    if (participant === undefined) {
      participant = { identity, sid: `PA_${identity}`, trackPublications: new Map() };
      this.remoteParticipants.set(identity, participant);
    }
    const publication = { sid: track.sid, track: new StandInRemoteTrack(track) };
    participant.trackPublications.set(track.sid, publication);
    if (announce) this.events.emit("trackSubscribed", publication.track, publication, participant);
    return true;
  }

  unsubscribe(sid: string): void {
    for (const participant of this.remoteParticipants.values()) participant.trackPublications.delete(sid);
  }
}

type Pcm = { data: Int16Array; sampleRate: number; channels: number; samplesPerChannel: number };
type Sink = (frame: Pcm | undefined) => void;
const KIND_AUDIO = 1;
let nextTrack = 0;

class StandInAudioFrame implements Pcm {
  constructor(readonly data: Int16Array, readonly sampleRate: number, readonly channels: number, readonly samplesPerChannel: number) {}
}

class StandInAudioSource {
  track?: StandInLocalAudioTrack;
  constructor(readonly sampleRate: number, readonly numChannels: number, _queueSizeMs?: number) {}
  async captureFrame(frame: object): Promise<void> {
    this.track?.forward(frame as Pcm);
  }
  clearQueue(): void {}
  async waitForPlayout(): Promise<void> {
    const samplesPerChannel = this.sampleRate / 100;
    for (let index = 0; index < 100; index += 1) {
      this.track?.forward(new StandInAudioFrame(new Int16Array(samplesPerChannel * this.numChannels), this.sampleRate, this.numChannels, samplesPerChannel));
    }
  }
  async close(): Promise<void> {}
}

export class StandInLocalAudioTrack {
  readonly sid = `TR_stand_in_${(nextTrack += 1)}`;
  readonly kind = KIND_AUDIO;
  private readonly sinks = new Set<Sink>();
  constructor(readonly name: string) {}

  static createAudioTrack(name: string, source: object): StandInLocalAudioTrack {
    const track = new StandInLocalAudioTrack(name);
    (source as StandInAudioSource).track = track;
    return track;
  }

  forward(frame: Pcm): void {
    for (const sink of this.sinks) sink(frame);
  }

  listen(sink: Sink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  async close(): Promise<void> {
    for (const sink of this.sinks) sink(undefined);
    this.sinks.clear();
  }
}

/** A subscriber's view of another participant's track. */
class StandInRemoteTrack {
  readonly kind = KIND_AUDIO;
  readonly sid: string;
  readonly name: string;
  constructor(readonly local: StandInLocalAudioTrack) {
    this.sid = local.sid;
    this.name = local.name;
  }
}

/** rtc-node's `AudioStream`: a web `ReadableStream` of the track's frames at the rate asked for. */
class StandInAudioStream extends ReadableStream<Pcm> {
  constructor(track: never, options: { sampleRate?: number; numChannels?: number } = {}) {
    const rate = options.sampleRate ?? 48_000;
    let stop: (() => void) | undefined;
    super({
      start(controller) {
        stop = (track as StandInRemoteTrack).local.listen((frame) => {
          if (frame === undefined) {
            controller.close();
            return;
          }
          const mono = toMonoPcm16(frame.data.subarray(0, frame.samplesPerChannel * frame.channels), frame.channels);
          const data = resamplePcm16(mono, frame.sampleRate, rate);
          controller.enqueue({ data, sampleRate: rate, channels: 1, samplesPerChannel: data.length });
        });
      },
      cancel() {
        stop?.();
      }
    });
  }
}

/** The parts of `@livekit/rtc-node` the audio binding takes, standing in for the real module. */
export const standInRtc: LiveKitAudioSdk = {
  AudioFrame: StandInAudioFrame,
  AudioSource: StandInAudioSource,
  LocalAudioTrack: StandInLocalAudioTrack,
  TrackPublishOptions: class { constructor(readonly init: { source: number }) {} },
  TrackSource: { SOURCE_MICROPHONE: 2 },
  AudioStream: StandInAudioStream,
  RoomEvent: { TrackSubscribed: "trackSubscribed" },
  TrackKind: { KIND_AUDIO }
};

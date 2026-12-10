import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import type { RealtimeRoomMediaFrame } from "@omega/core";

import type { LiveKitAudioFrameLike } from "./livekit-audio-input.js";
import {
  asyncFrames,
  subscribeLiveKitAudioTracks,
  type LiveKitAudioInputSdk,
  type LiveKitHeardParticipant,
  type LiveKitRemoteParticipantLike,
  type LiveKitRemoteTrackLike
} from "./livekit-audio-tracks.js";

const KIND_AUDIO = 1;
const KIND_VIDEO = 2;

/** `ms` of 16 kHz audio as 10 ms frames: a loud tone, or silence. */
function frames(ms: number, loud: boolean): LiveKitAudioFrameLike[] {
  return Array.from({ length: ms / 10 }, () => {
    const data = new Int16Array(160);
    if (loud) data.forEach((_, index) => { data[index] = index % 2 === 0 ? 8000 : -8000; });
    return { data, sampleRate: 16_000, channels: 1, samplesPerChannel: 160 };
  });
}

/**
 * rtc-node's AudioStream is a web ReadableStream of frames; this one plays a script, then waits, or
 * ends the way rtc-node's does when the track is unsubscribed (`closeAtEnd`).
 */
function fakeRtc(script: (track: LiveKitRemoteTrackLike) => LiveKitAudioFrameLike[], closeAtEnd = false) {
  const opened: { track: LiveKitRemoteTrackLike; options: unknown; cancelled: boolean }[] = [];
  const rtc: LiveKitAudioInputSdk = {
    AudioStream: class {
      constructor(track: never, options: { sampleRate?: number; numChannels?: number }) {
        const record = { track: track as LiveKitRemoteTrackLike, options, cancelled: false };
        opened.push(record);
        const queue = [...script(record.track)];
        return new ReadableStream<LiveKitAudioFrameLike>({
          pull(controller) {
            const next = queue.shift();
            if (next) controller.enqueue(next);
            else if (closeAtEnd) controller.close();
            // Otherwise an open track sends nothing more until it is cancelled.
          },
          cancel() {
            record.cancelled = true;
          }
        }) as never;
      }
    } as never,
    RoomEvent: { TrackSubscribed: "trackSubscribed", TrackUnsubscribed: "trackUnsubscribed" },
    TrackKind: { KIND_AUDIO }
  };
  return { rtc, opened };
}

function participant(identity: string, tracks: LiveKitRemoteTrackLike[] = []): LiveKitRemoteParticipantLike {
  return {
    identity,
    sid: `PA_${identity}`,
    trackPublications: new Map(tracks.map((track, index) => [`pub${index}`, { track }]))
  };
}

class FakeRoom extends EventEmitter {
  readonly remoteParticipants = new Map<string, LiveKitRemoteParticipantLike>();
}

async function first(source: AsyncIterable<RealtimeRoomMediaFrame>) {
  for await (const frame of source) return frame;
  return undefined;
}

async function all(source: AsyncIterable<RealtimeRoomMediaFrame>) {
  const read: RealtimeRoomMediaFrame[] = [];
  for await (const frame of source) read.push(frame);
  return read;
}

describe("subscribeLiveKitAudioTracks", () => {
  it("reads tracks already subscribed and tracks that arrive later, for the identities named", async () => {
    const { rtc, opened } = fakeRtc(() => [...frames(400, true), ...frames(800, false)]);
    const room = new FakeRoom();
    room.remoteParticipants.set("caller", participant("caller", [
      { kind: KIND_AUDIO, sid: "TR_mic", name: "mic" },
      { kind: KIND_VIDEO, sid: "TR_cam" }
    ]));
    room.remoteParticipants.set("bystander", participant("bystander", [{ kind: KIND_AUDIO, sid: "TR_other" }]));
    const heard: { frames: AsyncIterable<RealtimeRoomMediaFrame>; who: LiveKitHeardParticipant }[] = [];
    const subscription = subscribeLiveKitAudioTracks(rtc, room, {
      identities: ["caller", "late-caller"],
      voiceActivity: { endSilenceMs: 500 },
      onUtterances: (frames, who) => heard.push({ frames, who })
    });
    expect(heard.map((entry) => entry.who)).toEqual([{ identity: "caller", sid: "PA_caller", trackSid: "TR_mic" }]);
    expect(opened[0]!.options).toEqual({ sampleRate: 16_000, numChannels: 1 });

    room.emit("trackSubscribed", { kind: KIND_AUDIO, sid: "TR_late" }, {}, participant("late-caller"));
    room.emit("trackSubscribed", { kind: KIND_AUDIO, sid: "TR_late" }, {}, participant("late-caller"));
    room.emit("trackSubscribed", { kind: KIND_AUDIO, sid: "TR_x" }, {}, participant("bystander"));
    expect(heard.map((entry) => entry.who.trackSid)).toEqual(["TR_mic", "TR_late"]);
    expect([...subscription.tracks]).toEqual(["TR_mic", "TR_late"]);

    const utterance = await first(heard[0]!.frames);
    expect(utterance).toMatchObject({
      kind: "audio",
      final: true,
      mimeType: "audio/wav",
      participantIdentity: "caller",
      participantSid: "PA_caller",
      track: { id: "TR_mic", sid: "TR_mic", name: "mic", kind: "audio", participantIdentity: "caller" },
      metadata: { vad: { speechMs: 400, endedBy: "silence" } }
    });
    subscription.stop();
    expect(room.listenerCount("trackSubscribed")).toBe(0);
  });

  it("stop() cancels the open streams, and their utterance streams end", async () => {
    const { rtc, opened } = fakeRtc(() => frames(300, true));
    const room = new FakeRoom();
    room.remoteParticipants.set("caller", participant("caller", [{ kind: KIND_AUDIO, sid: "TR_mic" }]));
    let utterances: AsyncIterable<RealtimeRoomMediaFrame> | undefined;
    const subscription = subscribeLiveKitAudioTracks(rtc, room, { identities: ["caller"], onUtterances: (frames) => { utterances = frames; } });
    const reading = first(utterances!);
    await new Promise((resolve) => setTimeout(resolve, 10));
    subscription.stop();
    // The speech in progress is dropped: stop() is not the end of an utterance.
    expect(await reading).toBeUndefined();
    expect(opened[0]!.cancelled).toBe(true);
    room.emit("trackSubscribed", { kind: KIND_AUDIO, sid: "TR_new" }, {}, participant("caller"));
    expect(opened).toHaveLength(1);
    expect(room.listenerCount("trackUnsubscribed")).toBe(0);
  });

  it("reads a track again when it is subscribed again after its stream ended", async () => {
    // Unsubscribing ends rtc-node's AudioStream; subscribing again fires TrackSubscribed with the same sid.
    const { rtc, opened } = fakeRtc(() => [...frames(400, true), ...frames(800, false)], true);
    const room = new FakeRoom();
    const heard: AsyncIterable<RealtimeRoomMediaFrame>[] = [];
    const subscription = subscribeLiveKitAudioTracks(rtc, room, { identities: ["caller"], onUtterances: (frames) => heard.push(frames) });
    const mic = { kind: KIND_AUDIO, sid: "TR_mic" };
    room.emit("trackSubscribed", mic, {}, participant("caller"));
    expect(await all(heard[0]!)).toHaveLength(1);
    expect(subscription.tracks.has("TR_mic")).toBe(false);

    room.emit("trackSubscribed", { ...mic }, {}, participant("caller"));
    expect(opened).toHaveLength(2);
    expect(heard).toHaveLength(2);
    expect(await all(heard[1]!)).toHaveLength(1);
    subscription.stop();
  });

  it("reads a track again when TrackUnsubscribed came before its stream ended", async () => {
    const { rtc, opened } = fakeRtc(() => frames(300, true));
    const room = new FakeRoom();
    const heard: AsyncIterable<RealtimeRoomMediaFrame>[] = [];
    const subscription = subscribeLiveKitAudioTracks(rtc, room, { identities: ["caller"], onUtterances: (frames) => heard.push(frames) });
    const mic = { kind: KIND_AUDIO, sid: "TR_mic" };
    room.emit("trackSubscribed", mic, {}, participant("caller"));
    room.emit("trackUnsubscribed", mic, {}, participant("caller"));
    expect([...subscription.tracks]).toEqual([]);
    room.emit("trackSubscribed", { ...mic }, {}, participant("caller"));
    expect(opened).toHaveLength(2);
    expect(heard).toHaveLength(2);
    expect([...subscription.tracks]).toEqual(["TR_mic"]);
    subscription.stop();
    expect(opened.every((record) => record.cancelled)).toBe(true);
    // Utterances read after stop() end at once.
    expect(await all(heard[1]!)).toEqual([]);
  });

  it("an older stream that ends does not forget a newer subscription of the same track", async () => {
    const { rtc } = fakeRtc(() => [...frames(400, true), ...frames(800, false)], true);
    const room = new FakeRoom();
    const heard: AsyncIterable<RealtimeRoomMediaFrame>[] = [];
    const subscription = subscribeLiveKitAudioTracks(rtc, room, { identities: ["caller"], onUtterances: (frames) => heard.push(frames) });
    const mic = { kind: KIND_AUDIO, sid: "TR_mic" };
    room.emit("trackSubscribed", mic, {}, participant("caller"));
    room.emit("trackUnsubscribed", mic, {}, participant("caller"));
    room.emit("trackSubscribed", { ...mic }, {}, participant("caller"));
    await all(heard[0]!);
    expect([...subscription.tracks]).toEqual(["TR_mic"]);
    subscription.stop();
  });
});

describe("subscribeLiveKitAudioTracks reads only the microphones it names", () => {
  function roomWithMallory() {
    const room = new FakeRoom();
    room.remoteParticipants.set("caller", participant("caller", [{ kind: KIND_AUDIO, sid: "TR_caller" }]));
    room.remoteParticipants.set("mallory", participant("mallory", [{ kind: KIND_AUDIO, sid: "TR_mallory" }]));
    return room;
  }

  it("throws, opens no track and listens to no event, when it names no one", () => {
    const { rtc, opened } = fakeRtc(() => frames(300, true));
    const room = roomWithMallory();
    const heard: string[] = [];
    const subscribe = () => subscribeLiveKitAudioTracks(rtc, room, { onUtterances: (_frames, who) => heard.push(who.identity) });
    expect(subscribe).toThrow(TypeError);
    expect(subscribe).toThrow(/identities.*allowAnyParticipant: true/s);
    room.emit("trackSubscribed", { kind: KIND_AUDIO, sid: "TR_mallory_2" }, {}, participant("mallory"));
    expect(opened).toEqual([]);
    expect(heard).toEqual([]);
    expect(room.listenerCount("trackSubscribed")).toBe(0);
  });

  it("never opens the microphone of a participant it does not name, in the room or published later", () => {
    const { rtc, opened } = fakeRtc(() => frames(300, true));
    const room = roomWithMallory();
    const subscription = subscribeLiveKitAudioTracks(rtc, room, { identities: ["caller"], onUtterances: () => undefined });
    room.emit("trackSubscribed", { kind: KIND_AUDIO, sid: "TR_mallory_2" }, {}, participant("mallory"));
    room.emit("trackSubscribed", { kind: KIND_AUDIO, sid: "TR_caller_2" }, {}, participant("caller"));
    expect(opened.map((record) => record.track.sid)).toEqual(["TR_caller", "TR_caller_2"]);
    subscription.stop();
  });

  it("reads every participant's microphone only with allowAnyParticipant: true", () => {
    const { rtc, opened } = fakeRtc(() => frames(300, true));
    const room = roomWithMallory();
    const subscription = subscribeLiveKitAudioTracks(rtc, room, { allowAnyParticipant: true, onUtterances: () => undefined });
    expect(opened.map((record) => record.track.sid)).toEqual(["TR_caller", "TR_mallory"]);
    subscription.stop();
  });

  it("refuses identities together with allowAnyParticipant, and identities that are not a list of strings", () => {
    const { rtc, opened } = fakeRtc(() => frames(300, true));
    const room = roomWithMallory();
    room.remoteParticipants.set("c", participant("c", [{ kind: KIND_AUDIO, sid: "TR_c" }]));
    const onUtterances = () => undefined;
    expect(() => subscribeLiveKitAudioTracks(rtc, room, { identities: ["caller"], allowAnyParticipant: true, onUtterances })).toThrow(TypeError);
    expect(() => subscribeLiveKitAudioTracks(rtc, room, { identities: "caller" as unknown as string[], onUtterances })).toThrow(TypeError);
    expect(() => subscribeLiveKitAudioTracks(rtc, room, { identities: [7 as unknown as string], onUtterances })).toThrow(TypeError);
    // A hole is not an identity, though `some` and `every` skip holes.
    expect(() => subscribeLiveKitAudioTracks(rtc, room, { identities: [, "caller"] as unknown as string[], onUtterances })).toThrow(TypeError);
    expect(opened).toEqual([]);
  });
});

describe("asyncFrames", () => {
  it("passes an async iterable through and reads a ReadableStream through its reader", async () => {
    const list = frames(20, false);
    async function* iterable() { yield* list; }
    const source = iterable();
    expect(asyncFrames(source)).toBe(source);
    const read: LiveKitAudioFrameLike[] = [];
    for await (const frame of asyncFrames(new ReadableStream({ start(controller) { list.forEach((f) => controller.enqueue(f)); controller.close(); } }))) {
      read.push(frame);
    }
    expect(read).toEqual(list);
  });

  it("cancels the stream when the reader stops early, so the SDK stops decoding the track", async () => {
    let cancelled = false;
    const list = frames(30, true);
    const stream = new ReadableStream<LiveKitAudioFrameLike>({
      pull(controller) { const next = list.shift(); if (next) controller.enqueue(next); },
      cancel() { cancelled = true; }
    });
    for await (const frame of asyncFrames(stream)) {
      expect(frame.samplesPerChannel).toBe(160);
      break;
    }
    expect(cancelled).toBe(true);
  });
});

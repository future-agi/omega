/**
 * Find the audio tracks of the participants an agent listens to in a LiveKit room, and turn each into
 * utterance frames with `fromLiveKitAudioTrack`.
 *
 * A track can be subscribed before this runs (the participant was already in the room) or after (it
 * joins later, or publishes later), so both are handled: the tracks already subscribed are read at
 * once, and `TrackSubscribed` brings the rest. The room must be connected with `autoSubscribe: true`,
 * or you subscribe to the publications yourself. A track that is unsubscribed and subscribed again
 * is read again: `TrackUnsubscribed`, or the end of its stream, forgets it.
 *
 * The SDK comes in as an argument (`import * as rtc from "@livekit/rtc-node"`), so Omega depends on
 * no LiveKit package.
 */
import type { RealtimeRoomMediaFrame } from "@omega/core";

import {
  fromLiveKitAudioTrack,
  type LiveKitAudioFrameLike,
  type LiveKitAudioTrackOptions,
  type LiveKitVoiceActivityOptions
} from "./livekit-audio-input.js";

/** A remote track as the room reports it. */
export interface LiveKitRemoteTrackLike {
  readonly kind?: number | undefined;
  readonly sid?: string | undefined;
  readonly name?: string | undefined;
}

export interface LiveKitRemoteParticipantLike {
  readonly identity: string;
  readonly sid?: string | undefined;
  readonly trackPublications: ReadonlyMap<string, { readonly track?: LiveKitRemoteTrackLike | undefined; readonly source?: number | undefined }>;
}

/** The connected rtc-node `Room`: its remote participants and its event emitter. */
export interface LiveKitListeningRoomLike {
  readonly remoteParticipants: ReadonlyMap<string, LiveKitRemoteParticipantLike>;
  on(event: string, listener: (...args: never[]) => void): unknown;
  off(event: string, listener: (...args: never[]) => void): unknown;
}

/** A stream of PCM frames: rtc-node's `AudioStream` is a web `ReadableStream`. */
export type LiveKitAudioFrameStream =
  | AsyncIterable<LiveKitAudioFrameLike>
  | {
      getReader(): {
        read(): Promise<{ readonly done?: boolean | undefined; readonly value?: LiveKitAudioFrameLike | undefined }>;
        cancel?(reason?: unknown): Promise<void>;
        releaseLock?(): void;
      };
    };

/** What the listener needs from `import * as rtc from "@livekit/rtc-node"`. */
export interface LiveKitAudioInputSdk {
  readonly AudioStream: new (
    track: never,
    options: { readonly sampleRate?: number; readonly numChannels?: number }
  ) => LiveKitAudioFrameStream;
  readonly RoomEvent: { readonly TrackSubscribed: string; readonly TrackUnsubscribed?: string };
  readonly TrackKind: { readonly KIND_AUDIO: number };
}

/** The participant whose track was found. */
export interface LiveKitHeardParticipant {
  readonly identity: string;
  readonly sid?: string;
  readonly trackSid?: string;
}

export interface LiveKitAudioTrackSubscriptionOptions {
  /**
   * Whose audio is read: the session's owner, or every caller you let in. No other participant's track is opened.
   * Set this or `allowAnyParticipant: true`; with neither the call throws. This is the only gate on audio: the
   * adapter's `allowedParticipantIdentities` covers data-channel commands only.
   */
  readonly identities?: readonly string[];
  /**
   * Read every participant's audio, those in the room and those who join later. It cannot be combined with `identities`.
   * @default false
   */
  readonly allowAnyParticipant?: boolean;
  /** The rate the SDK resamples the track to before the detector reads it. Speech-to-text models want 16 kHz. @default 16000 */
  readonly sampleRate?: number;
  /** The voice-activity detector's thresholds. */
  readonly voiceActivity?: LiveKitVoiceActivityOptions;
  /** Called each time an audio track is subscribed, with its utterances as final WAV media frames. */
  onUtterances(frames: AsyncIterable<RealtimeRoomMediaFrame>, participant: LiveKitHeardParticipant): void;
}

export interface LiveKitAudioTrackSubscription {
  /** The tracks being read now, by track sid (or a generated key when the track has no sid). */
  readonly tracks: ReadonlySet<string>;
  /** Stop listening for new tracks and end the utterance streams of the ones being read. */
  stop(): void;
}

/** Read the audio of the participants you name, now and as their tracks arrive. */
export function subscribeLiveKitAudioTracks(
  rtc: LiveKitAudioInputSdk,
  room: LiveKitListeningRoomLike,
  options: LiveKitAudioTrackSubscriptionOptions
): LiveKitAudioTrackSubscription {
  const identities = listeningIdentities(options);
  const sampleRate = options.sampleRate ?? 16_000;
  const tracks = new Set<string>();
  // The track each key is reading, so an older stream that ends cannot forget a newer subscription.
  const reading = new Map<string, LiveKitRemoteTrackLike>();
  const controller = new AbortController();
  let unnamed = 0;

  const forget = (key: string, track: LiveKitRemoteTrackLike) => {
    if (reading.get(key) === track) {
      reading.delete(key);
      tracks.delete(key);
    }
  };

  const hear = (track: LiveKitRemoteTrackLike | undefined, participant: LiveKitRemoteParticipantLike | undefined) => {
    if (controller.signal.aborted || track === undefined || participant === undefined) {
      return;
    }
    if (track.kind !== rtc.TrackKind.KIND_AUDIO || (identities !== undefined && !identities.has(participant.identity))) {
      return;
    }
    const key = track.sid ?? `${participant.identity}#${(unnamed += 1)}`;
    if (tracks.has(key)) {
      return;
    }
    tracks.add(key);
    reading.set(key, track);
    const stream = new rtc.AudioStream(track as never, { sampleRate, numChannels: 1 });
    const frameOptions: LiveKitAudioTrackOptions = {
      ...(options.voiceActivity ?? {}),
      participantIdentity: participant.identity,
      ...(participant.sid !== undefined ? { participantSid: participant.sid } : {}),
      track: {
        ...(track.sid !== undefined ? { id: track.sid, sid: track.sid } : {}),
        ...(track.name !== undefined ? { name: track.name } : {}),
        kind: "audio",
        participantIdentity: participant.identity
      },
      signal: controller.signal
    };
    // stop() before anyone reads the utterances still cancels the stream: the SDK would otherwise
    // go on decoding the track into a buffer nobody reads.
    const cancelUnread = () => {
      if ("getReader" in stream) {
        const reader = stream.getReader();
        void reader.cancel?.(controller.signal.reason).catch(() => undefined);
        reader.releaseLock?.();
      }
    };
    controller.signal.addEventListener("abort", cancelUnread, { once: true });
    // When the stream ends (the track was unsubscribed) or the reader stops, forget the track, so
    // subscribing to it again opens a new stream.
    async function* frames() {
      controller.signal.removeEventListener("abort", cancelUnread);
      try {
        yield* asyncFrames(stream, controller.signal);
      } finally {
        forget(key, track as LiveKitRemoteTrackLike);
      }
    }
    options.onUtterances(fromLiveKitAudioTrack(frames(), frameOptions), {
      identity: participant.identity,
      ...(participant.sid !== undefined ? { sid: participant.sid } : {}),
      ...(track.sid !== undefined ? { trackSid: track.sid } : {})
    });
  };

  const onSubscribed = (track: LiveKitRemoteTrackLike, _publication: unknown, participant: LiveKitRemoteParticipantLike) => {
    hear(track, participant);
  };
  // The stream ends by itself (rtc-node closes it), and that flushes the last utterance; only the
  // key is forgotten here, so a subscription that comes before the end is read too.
  const onUnsubscribed = (track: LiveKitRemoteTrackLike) => {
    for (const [key, read] of reading) {
      if (read === track || (track.sid !== undefined && key === track.sid)) {
        forget(key, read);
      }
    }
  };
  const unsubscribedEvent = rtc.RoomEvent.TrackUnsubscribed;
  room.on(rtc.RoomEvent.TrackSubscribed, onSubscribed as (...args: never[]) => void);
  if (unsubscribedEvent !== undefined) {
    room.on(unsubscribedEvent, onUnsubscribed as (...args: never[]) => void);
  }
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) {
      hear(publication.track, participant);
    }
  }

  return {
    tracks,
    stop() {
      if (controller.signal.aborted) {
        return;
      }
      room.off(rtc.RoomEvent.TrackSubscribed, onSubscribed as (...args: never[]) => void);
      if (unsubscribedEvent !== undefined) {
        room.off(unsubscribedEvent, onUnsubscribed as (...args: never[]) => void);
      }
      controller.abort();
    }
  };
}

/** The identities to read, or `undefined` for everyone; throws unless the options name them one way. */
function listeningIdentities(options: LiveKitAudioTrackSubscriptionOptions): ReadonlySet<string> | undefined {
  const { identities } = options;
  if (identities !== undefined && (!Array.isArray(identities) || Array.from(identities).some((identity) => typeof identity !== "string"))) {
    throw new TypeError("subscribeLiveKitAudioTracks: identities must be a list of participant identities.");
  }
  if (options.allowAnyParticipant === true) {
    if (identities !== undefined) {
      throw new TypeError("subscribeLiveKitAudioTracks: allowAnyParticipant reads every participant, so it cannot be combined with identities.");
    }
    return undefined;
  }
  if (identities === undefined) {
    throw new TypeError(
      "subscribeLiveKitAudioTracks: name whose microphone to read. Set identities to the session's owner (or every caller who may speak to the agent), " +
        "or allowAnyParticipant: true to read every participant's audio."
    );
  }
  return new Set(identities);
}

/**
 * An rtc-node `AudioStream` (a web `ReadableStream`) or any async iterable, as an async iterable. A
 * stream is read through its own reader, so `signal` can cancel it: the SDK then stops decoding the
 * track and the iteration ends. A reader that stops early cancels the stream too.
 */
export function asyncFrames(stream: LiveKitAudioFrameStream, signal?: AbortSignal): AsyncIterable<LiveKitAudioFrameLike> {
  if (!("getReader" in stream)) {
    return stream;
  }
  return {
    async *[Symbol.asyncIterator]() {
      const reader = stream.getReader();
      const cancel = () => {
        void reader.cancel?.(signal?.reason).catch(() => undefined);
      };
      if (signal?.aborted === true) {
        cancel();
        return;
      }
      signal?.addEventListener("abort", cancel, { once: true });
      let ended = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done === true) {
            ended = true;
            return;
          }
          if (value === undefined) {
            return;
          }
          yield value;
        }
      } finally {
        signal?.removeEventListener("abort", cancel);
        // A reader that stops early (a `break`, a `return`) cancels the stream, so the SDK stops
        // decoding the track; once the lock is released, nothing else could.
        if (!ended) {
          cancel();
        }
        reader.releaseLock?.();
      }
    }
  };
}

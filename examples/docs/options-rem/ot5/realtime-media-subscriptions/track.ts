// RealtimeRoomMediaTrackSubscriptionOptions: listen to one track on the adapter directly, without a
// provider binding. Every frame the track emits becomes an audio part of the pending turn.
import {
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike,
  type RealtimeRoomMediaTrackSubscriptionOptions
} from "@omega/core";

type Track = RealtimeRoomMediaTrackSubscriptionOptions["track"];

export function listen(room: RealtimeRoomLike, mic: Track) {
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["caller-ana"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
  });
  const subscription = adapter.subscribeMediaTrack({
    track: mic,
    kind: "audio", // (1)
    participant: { identity: "caller-ana", sid: "PA_ana", name: "Ana" }, // (2)
    frameEventName: "audio-chunk", // (3)
    endedEventName: "unpublished",
    source: "user", // (4)
    metadata: { lane: "billing" }, // (5)
    frameMetadata: { codec: "opus", sampleRate: 48_000 }, // (6)
    commitOnFinalFrame: true, // (7)
    commitMetadata: { reason: "end of utterance" }
  });
  return { adapter, subscription };
}

export async function main() {
  const { SdkTrack, quietRoom } = await import("./sdk.ts");
  return listen(quietRoom(), new SdkTrack("mic-1", "audio/pcm"));
}

if (process.argv[1] === import.meta.filename) await main();

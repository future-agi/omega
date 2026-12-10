// A track whose room SDK emits frames and its end under its own event names.
import type { RealtimeRoomDataChannelAdapter, RealtimeTransportAdapterTrackBinding } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

type SdkTrack = RealtimeTransportAdapterTrackBinding["track"];

export function bindMicrophone(adapter: RealtimeRoomDataChannelAdapter, mic: SdkTrack) {
  const provider = createOmegaRoomRealtimeProvider({ id: "desk-room" });
  return provider.createBinding({
    adapter,
    tracks: [{
      id: "caller-mic",
      track: mic,
      kind: "audio", // (1)
      frameEventName: "audio-chunk", // (2)
      endedEventName: "unpublished", // (3)
      participantIdentity: "caller-ana", // (4)
      participantSid: "PA_ana",
      source: "user", // (5)
      commitOnFinalFrame: true, // (6)
      commitMetadata: { reason: "end of utterance" } // (7)
    }]
  });
}

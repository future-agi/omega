// Metadata on a track: through a provider binding, and on the adapter directly.
import type { RealtimeRoomDataChannelAdapter, RealtimeTransportAdapterTrackBinding } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

type SdkTrack = RealtimeTransportAdapterTrackBinding["track"];

export function tagFrames(adapter: RealtimeRoomDataChannelAdapter, bound: SdkTrack, direct: SdkTrack) {
  const binding = createOmegaRoomRealtimeProvider({ id: "desk-room" }).createBinding({
    adapter,
    metadata: { deployment: "blue" }, // (1)
    tracks: [{
      track: bound,
      metadata: { lane: "billing" }, // (2)
      frameMetadata: { codec: "opus" } // (3)
    }]
  });
  const subscription = adapter.subscribeMediaTrack({ // (4)
    track: direct,
    metadata: { lane: "billing" },
    frameMetadata: { codec: "opus" }
  });
  return { binding, subscription };
}

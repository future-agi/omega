// A room with two participants: each one's tracks inherit its peer, call and metadata.
import type { RealtimeRoomDataChannelAdapter, RealtimeTransportAdapterTrackBinding } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

type SdkTrack = RealtimeTransportAdapterTrackBinding["track"];

export function bindRoom(
  adapter: RealtimeRoomDataChannelAdapter,
  tracks: { anaMic: SdkTrack; anaCam: SdkTrack; interpreterMic: SdkTrack }
) {
  return createOmegaRoomRealtimeProvider({ id: "desk-room", provider: "livekit" }).createBinding({
    adapter,
    room: { id: "RM_42", name: "Support 42", region: "eu", metadata: { plan: "pro" } }, // (1)
    call: { id: "call-7", direction: "inbound" }, // (2)
    participants: [
      {
        peer: { identity: "caller-ana", sid: "PA_ana", name: "Ana" }, // (3)
        metadata: { tier: "gold" }, // (4)
        tracks: [
          { id: "ana-mic", track: tracks.anaMic, commitOnFinalFrame: true },
          { id: "ana-cam", track: tracks.anaCam, kind: "video", metadata: { tier: "silver" } } // (5)
        ]
      },
      {
        peer: { identity: "interpreter" },
        call: { id: "call-8", direction: "internal" }, // (6)
        tracks: [{ id: "interpreter-mic", track: tracks.interpreterMic }]
      }
    ]
  });
}

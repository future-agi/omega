// A browser visitor's microphone and screen, bound with the web provider.
import type { RealtimeRoomDataChannelAdapter, RealtimeRoomMediaFrameSource } from "@omega/core";
import { createOmegaWebRealtimeProvider, type OmegaWebRealtimeTrackLike } from "@omega/realtime-web-provider";

export function bindVisitor(
  adapter: RealtimeRoomDataChannelAdapter,
  mic: OmegaWebRealtimeTrackLike,
  screen: RealtimeRoomMediaFrameSource
) {
  const web = createOmegaWebRealtimeProvider({ id: "browser-desk" });
  return web.createBinding({
    adapter,
    room: { id: "web-42" },
    peer: { identity: "visitor-7" }, // (1)
    tracks: [{
      id: "mic",
      track: mic, // (2)
      commitOnFinalFrame: true,
      commitMetadata: { input: "voice" },
      metadata: { page: "/checkout" }
    }],
    frameSources: [{
      id: "screen",
      kind: "video",
      frames: screen, // (3)
      source: "frontend",
      commitOnEnd: false
    }],
    metadata: { widget: "v2" }, // (4)
    autoStartMedia: false // (5)
  });
}

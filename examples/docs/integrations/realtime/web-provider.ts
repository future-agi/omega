// The web provider: a room provider for browser clients over WebRTC, with helpers for the tracks a
// browser publishes.
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomLike } from "@omega/core";
import {
  createOmegaWebRealtimeProvider,
  type OmegaWebRealtimeTrackLike
} from "@omega/realtime-web-provider";

export function bindBrowser(room: RealtimeRoomLike, mic: OmegaWebRealtimeTrackLike) {
  const web = createOmegaWebRealtimeProvider({ id: "browser-desk" }); // (1)
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["visitor"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
  });
  const binding = web.createBinding({
    adapter,
    tracks: [{ id: "browser-mic", track: mic, commitOnFinalFrame: true }] // (2)
  });
  return { descriptor: web.roomProvider.adapter.descriptor, binding };
}

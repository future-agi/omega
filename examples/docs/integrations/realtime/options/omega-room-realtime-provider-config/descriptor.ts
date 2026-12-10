// OmegaRoomRealtimeProviderConfig: id, name, provider, runtimes, protocols, capabilities and
// metadata describe the vendor. The kit and the release gate read the descriptor built from them.
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

export function main() {
  const byDefault = createOmegaRoomRealtimeProvider(); // (1)
  const audioOnly = createOmegaRoomRealtimeProvider({
    id: "desk-room",
    name: "Support desk room",
    provider: "livekit", // (2)
    runtimes: ["server"], // (3)
    protocols: ["webrtc", "data-channel"],
    capabilities: { video: false, recording: false }, // (4)
    metadata: { region: "eu" }
  });
  return { byDefault: byDefault.adapter.descriptor, audioOnly: audioOnly.adapter.descriptor };
}

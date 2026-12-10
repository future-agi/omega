// OmegaRoomRealtimeBindingOptions and OmegaRoomRealtimeCredentialPolicy: what a binding connects,
// and when it refuses to.
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomLike } from "@omega/core";
import {
  createOmegaRoomRealtimeProvider,
  type OmegaRoomRealtimeBindingOptions
} from "@omega/realtime-room-provider";

export function bind(room: RealtimeRoomLike, extra: Partial<OmegaRoomRealtimeBindingOptions> = {}) {
  const provider = createOmegaRoomRealtimeProvider({
    id: "desk-room",
    credentials: [{ id: "apiKey", use: "api_key", reference: { name: "ROOM_API_KEY" } }]
  });
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["caller-ana"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
  });
  return provider.createBinding({
    adapter,
    room: { id: "room-1", name: "Support", region: "eu" }, // (1)
    peer: { identity: "caller-ana" }, // (2)
    call: { id: "call-7", direction: "inbound" },
    statsPollers: [{ id: "rtt", sample: () => ({ latencyMs: 40 }) }], // (3)
    interruptControllers: [{ id: "player", interrupt: () => {} }], // (4)
    metadata: { deployment: "blue" },
    ...extra // (5)
  });
}

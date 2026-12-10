// An agent in a realtime room: the data-channel adapter listens on the room, runs each command
// through a realtime session, and publishes acknowledgements, session events and answers back.
import {
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel,
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike
} from "@omega/core";

export function joinRoom(room: RealtimeRoomLike) {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini")) // (1)
  });
  const adapter = createRealtimeRoomDataChannelAdapter({
    room, // (2)
    topic: "omega.realtime", // (3)
    allowedParticipantIdentities: ["caller"], // (4)
    agent: {
      id: "support-desk",
      name: "Support desk",
      instructions: "You answer callers in one short sentence.",
      model: "openai:gpt-4o-mini"
    },
    runtime,
    sessionId: "call-1"
  });
  return adapter.start(); // (5)
}

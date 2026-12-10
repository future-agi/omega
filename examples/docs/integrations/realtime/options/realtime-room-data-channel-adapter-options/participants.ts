// RealtimeRoomDataChannelAdapterOptions: who may drive the session, and how much of each turn's
// tool results the room sees.
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomLike } from "@omega/core";

export function joinRoom(room: RealtimeRoomLike, bannedSids: ReadonlySet<string>) {
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" },
    topic: "omega.realtime",
    allowedParticipantIdentities: ["caller", "supervisor"], // (1)
    authorizeParticipant: ({ participant }) => !bannedSids.has(participant?.sid ?? ""), // (2)
    publishOptions: { destinationIdentities: ["caller", "supervisor"] }, // (3)
    turnResultToolResults: "summary" // (4)
  });
  adapter.start();
  return adapter;
}

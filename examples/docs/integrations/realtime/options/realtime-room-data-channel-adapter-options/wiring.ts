// RealtimeRoomDataChannelAdapterOptions: incomingEventName, channelId, publishOptions, send and
// eventStore: where the adapter listens, how it publishes, and where the events go.
import {
  InMemoryRealtimeEventSink,
  createRealtimeRoomDataChannelAdapter,
  type RealtimeDataChannelOutgoingMessage,
  type RealtimeRoomLike
} from "@omega/core";

export function joinRoom(room: RealtimeRoomLike) {
  const audit: RealtimeDataChannelOutgoingMessage[] = [];
  const eventStore = new InMemoryRealtimeEventSink(); // (1)
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["caller"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" },
    topic: "omega.realtime",
    incomingEventName: "data", // (2)
    channelId: "desk-channel", // (3)
    publishOptions: { destinationIdentities: ["caller"], reliable: false }, // (4)
    send: (message) => { audit.push(message); }, // (5)
    eventStore
  });
  adapter.start();
  return { adapter, audit, eventStore };
}

// RealtimeRoomDataChannelAdapterOptions: the session details the adapter passes on to its session,
// and the transport descriptor it records by default.
import {
  InMemoryRealtimeEventSink,
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike
} from "@omega/core";

export async function main(room: RealtimeRoomLike) {
  const eventStore = new InMemoryRealtimeEventSink();
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["caller"],
    agent: { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" },
    eventStore,
    dispatch: { id: "dispatch-9" }, // (1)
    job: { id: "job-3" },
    transportStats: [{ latencyMs: 80 }],
    transportStatsWindowSize: 2
  });
  await adapter.bridge.session.start();
  const started = (await eventStore.list())[0]!.data;
  return {
    dispatch: adapter.bridge.session.dispatch,
    job: adapter.bridge.session.job,
    stats: adapter.bridge.session.transportStats,
    transport: started.transport // (2)
  };
}

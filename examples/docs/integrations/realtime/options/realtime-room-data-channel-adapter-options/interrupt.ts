// RealtimeRoomDataChannelAdapterOptions.onInterrupt, and interrupt sinks: what happens when a
// client sends realtime.response.interrupt, for example when the caller starts talking.
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomLike } from "@omega/core";

export function joinRoom(room: RealtimeRoomLike) {
  const stopped: string[] = [];
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["caller"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" },
    topic: "omega.realtime",
    onInterrupt: (event, options) => { stopped.push(`onInterrupt: ${options.reason}`); } // (1)
  });
  adapter.addInterruptSink({ // (2)
    id: "speaker",
    interrupt: () => { stopped.push("speaker: stop playback"); }
  });
  adapter.start();
  return { adapter, stopped };
}

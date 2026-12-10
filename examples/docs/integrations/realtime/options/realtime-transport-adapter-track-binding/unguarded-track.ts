// Run by frame-errors.test.ts in a child process: a track bound straight onto a Node EventEmitter, so
// nothing handles its listener's rejection. `bad-frame` emits a frame with no data; `after-close`
// emits a good frame after a client closed the session. Either one ends the process.
import { EventEmitter } from "node:events";
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";
import { FakeRoom, words } from "../../fake-room.ts";

export async function main(mode: string) {
  const room = new FakeRoom();
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    allowedParticipantIdentities: ["caller"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" },
    topic: "omega.realtime"
  });
  adapter.start();
  const mic = new EventEmitter();
  createOmegaRoomRealtimeProvider({ id: "desk-room" }).createBinding({
    adapter,
    tracks: [{ track: mic, kind: "audio" }]
  });
  if (mode === "after-close") {
    await room.send({ id: "c1", kind: "realtime.session.close", reason: "caller left" });
    mic.emit("frame", { data: words("hello?") });
  } else {
    mic.emit("frame", { sequence: 1 });
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  console.log("still running");
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? "bad-frame");

// Challenge 3 of the voice agent tutorial: let a supervisor in. Step 6 admits only the caller: only the
// caller's commands reach the agent, and only the caller receives the answers on the data channel. Here a
// supervisor may send commands too, both receive every answer, and anyone else is still ignored.
import type { RealtimeRoomLike } from "@future-agi/omega-core";
import { joinRoom, type Speaker } from "../room.ts";

export function joinRoomWithSupervisor(room: RealtimeRoomLike, caller: string, supervisor: string, speaker: Speaker) {
  return joinRoom(room, [caller, supervisor], speaker); // (1)
}

export function main(room: RealtimeRoomLike, speaker: Speaker) {
  return joinRoomWithSupervisor(room, "caller", "supervisor", speaker);
}

// Orchestration "Agent rooms", the transport: every send is also published as bytes on the room's
// transport, and joins and leaves are presence events. The default InMemoryRoomTransport runs over
// the loopback realtime pair; any object with the RoomTransport methods can replace it.
import {
  ROOM_SHARED_STATE_TOPIC, createAgentRoom, type InteractionParticipant, type RoomMessageEvent,
  type RoomPublishOptions, type RoomTransport
} from "@omega/core";

const member = (id: string): InteractionParticipant => ({
  id, kind: "agent", displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
});

/** A transport that keeps what it is asked to publish, for a bridge to another process. */
class RecordingTransport implements RoomTransport { // (1)
  readonly published: Array<{ fromId: string; options: RoomPublishOptions; text: string }> = [];
  publish(fromId: string, payload: Uint8Array, options: RoomPublishOptions = {}): void {
    this.published.push({ fromId, options, text: new TextDecoder().decode(payload) });
  }
  onMessage(): void {}
  onJoin(): void {}
  onLeave(): void {}
  notifyJoin(): void {}
  notifyLeave(): void {}
}

export async function main() {
  const room = createAgentRoom({ participants: [member("planner"), member("coder")] });
  const heard: RoomMessageEvent[] = [];
  const presence: string[] = [];
  room.transport.onMessage((event) => heard.push(event)); // (2)
  room.transport.onJoin((event) => presence.push(`join ${event.participantId}`));
  room.transport.onLeave((event) => presence.push(`leave ${event.participantId}`));

  room.join(member("tester"));
  room.sendTo("planner", ["coder"], { file: "src/health.ts" }, { topic: ROOM_SHARED_STATE_TOPIC });
  room.broadcast("coder", "patch ready");
  room.leave("tester");
  await new Promise((resolve) => setImmediate(resolve)); // (3)

  for (const event of heard) {
    const text = new TextDecoder().decode(event.payload);
    const topic = event.topic ?? "(default topic)";
    console.log(`${event.kind} from ${event.fromId} on ${topic}: ${text}`);
  }
  console.log(presence.join(", "));

  const recording = new RecordingTransport();
  const bridged = createAgentRoom({
    participants: [member("planner"), member("coder")],
    transport: recording
  });
  bridged.sendTo("planner", ["coder"], { file: "src/health.ts" }, { topic: "reviews" });
  console.log(`custom transport got: ${JSON.stringify(recording.published[0])}`);
  return { heard, presence, published: recording.published };
}

if (process.argv[1] === import.meta.filename) await main();

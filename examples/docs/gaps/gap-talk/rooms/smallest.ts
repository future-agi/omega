// Orchestration "Agent rooms", smallest working example: three agents join one room, one addresses
// another directly, then broadcasts to everyone, and the room's delivery log records each hop.
import { createAgentRoom, type InteractionParticipant } from "@omega/core";

export async function main() {
  const member = (id: string): InteractionParticipant => ({
    id,
    kind: "agent",
    displayName: id,
    permissions: { canSpeak: true, canHear: true, canAddress: true } // (1)
  });
  const inbox: string[] = [];
  let tick = 0;
  let seq = 0;
  const room = createAgentRoom({
    sessionId: "standup",
    participants: [member("planner"), member("coder"), member("tester")],
    onDeliver: (_frame, fromId, toId, message) => { // (2)
      inbox.push(`${toId} got ${JSON.stringify(message.content)} from ${fromId}`);
    },
    clock: () => 1_000 + tick++, // (3)
    idGen: () => `d${++seq}`
  });

  room.sendTo("planner", ["coder"], { task: "add the /health route" }); // (4)
  room.broadcast("planner", { note: "standup ends at 10:15" }); // (5)

  for (const line of inbox) console.log(line);
  for (const entry of room.deliveryLog()) {
    console.log(`${entry.deliveryId} ${entry.fromId} -> ${entry.toId}: ${entry.status}`);
  }
  return { inbox, log: room.deliveryLog() };
}

if (process.argv[1] === import.meta.filename) await main();

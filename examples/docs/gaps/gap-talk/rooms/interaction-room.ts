// Orchestration "Agent rooms", the interaction room under every agent room: humans and agents are
// peers, three permissions gate each delivery, the floor is a FIFO queue, and the log keeps every
// delivery and every block with its reason.
import { OMEGA_SEMANTIC_MEDIA_PROTOCOL, createInteractionRoom } from "@omega/core";
import type { SemanticMediaFrame } from "@omega/core";

export async function main() {
  let tick = 0;
  let seq = 0;
  const room = createInteractionRoom({
    sessionId: "support-42",
    participants: [
      { id: "customer", kind: "human", displayName: "Dana",
        permissions: { canSpeak: true, canHear: true, canAddress: true } },
      { id: "support", kind: "agent", displayName: "Support agent",
        permissions: { canSpeak: true, canHear: true, canAddress: true } },
      { id: "supervisor", kind: "agent", displayName: "Supervisor", role: "observer", // (1)
        permissions: { canSpeak: false, canHear: true, canAddress: false } }
    ],
    clock: () => 5_000 + tick++,
    idGen: () => `r${++seq}`
  });
  const frame = (frameId: string, intent: string): SemanticMediaFrame => ({
    protocol: OMEGA_SEMANTIC_MEDIA_PROTOCOL, frameId, timestampMs: 0, turnSignal: "start",
    fidelity: "semantic", intent
  });

  const asked = room.route(frame("f1", "My order never arrived"), "customer"); // (2)
  const whisper = room.route(frame("f2", "Please check this"), "support", {
    addresseeIds: ["supervisor"] // (3)
  });
  const muted = room.route(frame("f3", "Offer a refund"), "supervisor"); // (4)

  room.requestFloor("support"); // (5)
  room.requestFloor("customer");
  const queued = room.floorState();
  room.leave("support"); // (6)
  const afterLeave = room.floorState();

  console.log(`broadcast: ${asked.deliveredCount} delivered, ${asked.blockedCount} blocked`);
  console.log(`directed:  ${whisper.deliveredCount} delivered, ${whisper.blockedCount} blocked`);
  console.log(`observer:  ${muted.deliveredCount} delivered, ${muted.blockedCount} blocked`);
  console.log(`floor: ${queued.holderId} holds, ${queued.queue.join(", ")} waits`);
  console.log(`support leaves: ${afterLeave.holderId} holds`);
  for (const entry of room.deliveryLog()) {
    const why = entry.blockReason !== undefined ? ` ${entry.blockReason}` : "";
    console.log(`${entry.frameId} ${entry.fromId} -> ${entry.toId}: ${entry.status}${why}`);
  }
  return { asked, whisper, muted, queued, afterLeave, log: room.deliveryLog() };
}

if (process.argv[1] === import.meta.filename) await main();

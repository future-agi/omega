// Orchestration "Agent rooms", deterministic replay: two rooms built with the same session id,
// clock and id generator, fed the same sends, produce byte-identical delivery logs. The
// AgentMessage records the sends return take fresh ids and wall-clock timestamps.
import { createAgentRoom, type InteractionParticipant } from "@omega/core";

function run() {
  const member = (id: string): InteractionParticipant => ({
    id, kind: "agent", displayName: id,
    permissions: { canSpeak: true, canHear: true, canAddress: true }
  });
  let tick = 0;
  let seq = 0;
  const room = createAgentRoom({
    sessionId: "replay-1",
    participants: [member("a"), member("b"), member("c")],
    clock: () => 1_700_000_000_000 + tick++, // (1)
    idGen: () => `evt-${++seq}` // (2)
  });
  const sent = [
    room.sendTo("a", ["b"], { step: 1 }),
    room.broadcast("b", { step: 2 }),
    room.sendTo("c", ["a", "b"], { step: 3 })
  ];
  return { log: JSON.stringify(room.deliveryLog()), messageIds: sent.map((m) => m.id) };
}

export async function main() {
  const first = run();
  const second = run();
  console.log(`delivery logs identical: ${first.log === second.log}`);
  console.log(`deliveries: ${JSON.parse(first.log).length}`);
  console.log(`message ids identical:   ${first.messageIds.join() === second.messageIds.join()}`);
  return { first, second };
}

if (process.argv[1] === import.meta.filename) await main();

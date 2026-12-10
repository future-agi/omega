// Orchestration "Agent rooms", under failure: the room calls onDeliver without awaiting it, so the
// handler catches its own errors; an unknown sender or a duplicate join throws at once; a message
// to an absent member is blocked in the log and queued in the mailbox.
import { createAgentRoom, type InteractionParticipant } from "@omega/core";

const member = (id: string): InteractionParticipant => ({
  id, kind: "agent", displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
});

export async function main() {
  const failures: string[] = [];
  const room = createAgentRoom({
    participants: [member("lead"), member("worker")],
    onDeliver: async (_frame, fromId, toId, message) => {
      try { // (1)
        const what = JSON.stringify(message.content);
        if (toId === "worker") throw new Error(`worker is busy, dropped ${what}`);
      } catch (error) {
        failures.push(`${fromId} -> ${toId}: ${(error as Error).message}`);
      }
    }
  });

  room.sendTo("lead", ["worker"], "rebuild the index"); // (2)
  const thrown: string[] = [];
  for (const attempt of [
    () => room.sendTo("ghost", ["worker"], "hello"), // (3)
    () => room.join(member("lead")),
    () => room.requestFloor("ghost")
  ]) {
    try {
      attempt();
    } catch (error) {
      thrown.push((error as Error).message.replace(/"ir_[^"]+"/, "<room>"));
    }
  }
  room.sendTo("lead", ["reviewer"], "please review PR 12"); // (4)
  await new Promise((resolve) => setImmediate(resolve));
  const queued = await room.mailboxStore.listDeliveries({ toId: "reviewer" });

  for (const line of failures) console.log(`handler caught: ${line}`);
  for (const line of thrown) console.log(`threw: ${line}`);
  const blocked = room.deliveryLog().at(-1)?.blockReason;
  console.log(`absent reviewer: ${blocked}, ${queued.length} queued`);
  return { failures, thrown, queued };
}

if (process.argv[1] === import.meta.filename) await main();

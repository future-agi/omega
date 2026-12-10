// Agent room options: sessionId, participants and join, defaultIntent, and a file-backed
// mailboxStore whose queued deliveries a later process can claim.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAgentMailboxStore, createAgentRoom, type InteractionParticipant } from "@omega/core";

const member = (id: string): InteractionParticipant => ({
  id, kind: "agent", displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
});

export async function main() {
  const named = createAgentRoom({ sessionId: "sprint-12-review" }); // (1)
  const minted = [createAgentRoom(), createAgentRoom()].map((room) => room.sessionId);
  const shaped = minted.every((id) => /^ir_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id));
  console.log(`named: ${named.sessionId}; minted: ir_<uuid> ${shaped}, ` +
    `distinct ${minted[0] !== minted[1]}`);

  const room = createAgentRoom({ participants: [member("lead")] }); // (2)
  room.join(member("worker"));
  const members = room.participants().map((p) => p.id);
  console.log(`members: ${members.join(", ")}`);

  const plain = createAgentRoom({ participants: [member("lead"), member("worker")] })
    .sendTo("lead", ["worker"], "status?");
  const statusRoom = createAgentRoom({
    participants: [member("lead"), member("worker")],
    defaultIntent: "status" // (1)
  });
  const status = statusRoom.sendTo("lead", ["worker"], "status?");
  console.log(`intent with no defaultIntent: ${plain.intent}; with "status": ${status.intent}`);

  const file = join(mkdtempSync(join(tmpdir(), "omega-room-")), "mailbox.json");
  const durable = createAgentRoom({
    participants: [member("lead")],
    mailboxStore: new FileAgentMailboxStore(file) // (1)
  });
  durable.sendTo("lead", ["night-shift"], { task: "rotate the logs" });
  const later = new FileAgentMailboxStore(file); // (2)
  for (let wait = 0; wait < 200; wait += 1) { // (3)
    if ((await later.listDeliveries({ toId: "night-shift" })).length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const claimed = await later.claimNextDelivery({ toId: "night-shift" }, { id: "night-shift" });
  console.log(`night-shift claims ${JSON.stringify(claimed?.message.content)}: ${claimed?.status}`);

  return {
    named: named.sessionId,
    minted,
    members,
    plainIntent: plain.intent,
    statusIntent: status.intent,
    claimed: claimed?.message.content,
    claimedStatus: claimed?.status
  };
}

if (process.argv[1] === import.meta.filename) await main();

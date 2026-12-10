// Orchestration "Agent rooms", complex example: a design review. A lead posts a proposal; a chair
// model picks who speaks next (LlmSpeakerSelect); the floor queues the others; the security
// reviewer addresses the cost reviewer, who is offline, so the message waits in the room's mailbox
// until cost joins; every reviewer answers from what the room delivered to it.
import { LlmSpeakerSelect, createAgentRoom, runAgent } from "@omega/core";
import type { InteractionParticipant } from "@omega/core";

const ROLES: Record<string, string> = {
  architect: "You are the architect in a design review. Reply in one sentence.",
  security: "You are the security reviewer in a design review. Reply in one sentence.",
  cost: "You are the cost reviewer in a design review. Reply in one sentence."
};

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const person = (id: string, kind: "agent" | "human" = "agent"): InteractionParticipant => ({
    id, kind, displayName: id, permissions: { canSpeak: true, canHear: true, canAddress: true }
  });
  const heard = new Map<string, string[]>();
  const transcript: string[] = [];
  let pick: string | undefined;
  let tick = 0;
  let seq = 0;
  const room = createAgentRoom({
    sessionId: "design-review",
    participants: [person("lead", "human"), person("architect"), person("security")], // (1)
    speakerPolicy: new LlmSpeakerSelect(() => pick), // (2)
    onDeliver: (_frame, fromId, toId, message) => {
      const said = (message.content as { said: string }).said;
      heard.set(toId, [...(heard.get(toId) ?? []), `${fromId}: ${said}`]);
    },
    clock: () => 1_000 + tick++,
    idGen: () => `d${++seq}`
  });

  const chairPicks = async (candidates: string[]) => { // (3)
    const chair = {
      name: "Chair", model, instructions: "You chair a design review. Reply with one member id."
    };
    const asked = `Transcript:\n${transcript.join("\n")}\nWho speaks next? One of: ${candidates}`;
    const id = String((await runAgent(chair, asked)).content).trim();
    pick = candidates.includes(id) ? id : candidates[0];
  };
  const speak = async (id: string) => {
    if (room.floorState().holderId !== id) throw new Error(`${id} does not hold the floor`); // (4)
    const reply = await runAgent(
      { name: id, model, instructions: ROLES[id] ?? "" },
      `What you heard in the review:\n${(heard.get(id) ?? []).join("\n")}\nYour view?`
    );
    const said = String(reply.content).trim();
    transcript.push(`${id}: ${said}`);
    room.broadcast(id, { said });
    console.log(`${id}: ${said}`);
  };
  const floor = () => {
    const { holderId, queue } = room.floorState();
    return `floor: ${holderId}${queue.length > 0 ? `, waiting: ${queue.join(", ")}` : ""}`;
  };

  const proposal = "Move checkout to the payment provider's hosted page.";
  transcript.push(`lead: ${proposal}`);
  room.broadcast("lead", { said: proposal });
  console.log(`lead: ${proposal}`);

  await chairPicks(["architect", "security"]);
  room.requestFloor("security"); // (5)
  room.requestFloor("security");
  console.log(`chair picks ${pick}; ${floor()}`);
  await speak("architect");
  room.releaseFloor("architect");
  console.log(floor());
  await speak("security");
  room.sendTo("security", ["cost"], { said: "The hosted page adds a 0.4% fee. In budget?" });
  console.log("security -> cost: cost is offline, the message waits in its mailbox"); // (6)
  room.releaseFloor("security");
  await new Promise((resolve) => setImmediate(resolve));

  room.join(person("cost")); // (7)
  const mailbox = room.mailboxStore;
  const waiting = await mailbox.claimNextDelivery({ toId: "cost" }, { id: "cost" });
  if (waiting !== undefined) {
    const said = (waiting.message.content as { said: string }).said;
    heard.set("cost", [...transcript, `${waiting.message.from.id} (to you): ${said}`]);
    console.log(`cost joins and reads 1 mailbox message from ${waiting.message.from.id}`);
  }
  await chairPicks(["architect", "cost"]);
  room.requestFloor("architect");
  console.log(`chair picks ${pick}; ${floor()}`);
  await speak("cost");
  room.releaseFloor("cost");

  console.log("delivery log:");
  for (const entry of room.deliveryLog()) {
    const route = `${entry.fromId} -> ${entry.toId}`.padEnd(22);
    const why = entry.blockReason !== undefined ? ` (${entry.blockReason})` : "";
    console.log(`  ${entry.deliveryId.padEnd(4)}${route}${entry.status}${why}`);
  }
  return { transcript, log: room.deliveryLog(), heard };
}

if (process.argv[1] === import.meta.filename) await main();

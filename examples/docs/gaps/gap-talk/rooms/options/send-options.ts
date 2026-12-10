// The options of sendTo and broadcast: intent and conversationId land on the returned
// AgentMessage; topic travels on the transport; an absent recipient gets the per-call intent in
// its mailbox.
import { createAgentRoom, type InteractionParticipant, type RoomMessageEvent } from "@omega/core";

const member = (id: string): InteractionParticipant => ({
  id, kind: "agent", displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
});

export async function main() {
  const room = createAgentRoom({ participants: [member("lead"), member("coder")] });
  const onWire: RoomMessageEvent[] = [];
  room.transport.onMessage((event) => onWire.push(event));

  const asked = room.sendTo("lead", ["coder", "reviewer"], { ask: "can you take PR 12?" }, {
    intent: "negotiation", // (1)
    topic: "pr-12", // (2)
    conversationId: "pr-12-thread" // (3)
  });
  const told = room.broadcast("lead", "merge freeze at 17:00", { intent: "status" });
  await new Promise((resolve) => setImmediate(resolve));
  const mailbox = await room.mailboxStore.listDeliveries({ toId: "reviewer" }); // (4)
  const topics = onWire.map((event) => event.topic ?? "(none)");
  const copy = mailbox[0]?.message;

  console.log(`asked: ${asked.intent} to ${asked.to.id}, conversation ${asked.conversationId}`);
  console.log(`told: ${told.intent} to ${told.to.id}`);
  console.log(`topics on the transport: ${topics.join(", ")}`);
  console.log(`reviewer's mailbox copy: ${copy?.intent}, conversation ${copy?.conversationId}`);
  return {
    asked: { intent: asked.intent, to: asked.to.id, conversationId: asked.conversationId },
    told: { intent: told.intent, to: told.to.id },
    topics,
    mailboxIntent: copy?.intent,
    mailboxConversation: copy?.conversationId
  };
}

if (process.argv[1] === import.meta.filename) await main();

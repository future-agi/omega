// Live conversation, smallest example: a caller speaks, the agent starts its answer on the partial
// transcript, and when the caller's turn ends the answer goes out over the transport.
import {
  createLiveConversation,
  createLoopbackRealtimeTransportPair,
  type InteractionParticipant
} from "@omega/core";

const member = (id: string, kind: "human" | "agent"): InteractionParticipant => ({
  id,
  kind,
  displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
});

export async function main() {
  const [agentSide, phone] = createLoopbackRealtimeTransportPair(); // (1)
  const heard: string[] = [];
  phone.onReceive((frame) => heard.push(new TextDecoder().decode(frame.data)));
  await phone.negotiate({});

  const conversation = createLiveConversation({
    transport: agentSide,
    agentId: "desk",
    agentTurn: ({ input }) => ({ text: `We open at nine. (You asked: ${input})` }), // (2)
    participants: [member("caller", "human"), member("desk", "agent")],
    conversationId: "call-1"
  });
  await conversation.connect(); // (3)

  await conversation.ingestSignal({
    fromId: "caller",
    sequence: 1,
    signal: { kind: "transcript.partial", text: "When do you open" } // (4)
  });
  await conversation.ingestSignal({
    fromId: "caller",
    sequence: 2,
    signal: { kind: "manual.commit" } // (5)
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  for (const event of conversation.events()) console.log(event.type);
  console.log(`phone heard: ${heard.join(" | ")}`);
  conversation.close();
  return { events: conversation.events(), heard };
}

if (process.argv[1] === import.meta.filename) await main();

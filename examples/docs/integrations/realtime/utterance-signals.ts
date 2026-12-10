// A live conversation fed from a microphone: 20 ms PCM frames are cut into utterances at the
// pauses, each utterance is transcribed once, and its text reaches the conversation as one signal.
import {
  createLiveConversation,
  createLoopbackRealtimeTransportPair,
  createOmegaUtteranceBuffer,
  type InteractionParticipant,
  type OmegaSpeechProvider
} from "@omega/core";

const member = (id: string, kind: "human" | "agent"): InteractionParticipant => ({
  id,
  kind,
  displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
});

export async function main(speech: OmegaSpeechProvider, microphone: Iterable<Uint8Array>) {
  const [agentSide, phone] = createLoopbackRealtimeTransportPair();
  const heard: string[] = [];
  phone.onReceive((frame) => heard.push(new TextDecoder().decode(frame.data)));
  await phone.negotiate({});
  const conversation = createLiveConversation({
    transport: agentSide,
    agentId: "desk",
    agentTurn: ({ input }) => ({ text: `We open at nine. (You asked: ${input})` }),
    participants: [member("caller", "human"), member("desk", "agent")],
    conversationId: "call-1"
  });
  await conversation.connect();

  const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: 16_000 }, speech }); // (1)
  let sequence = 0;
  for (const frame of microphone) {
    const utterance = await buffer.append(frame); // (2)
    if (utterance?.transcript === undefined) continue;
    console.log(`utterance (${utterance.reason}, ${utterance.durationMs} ms): ${utterance.transcript}`);
    await conversation.ingestSignal({
      fromId: "caller",
      sequence: ++sequence,
      signal: { kind: "transcript.partial", text: utterance.transcript } // (3)
    });
    await conversation.ingestSignal({ fromId: "caller", sequence: ++sequence, signal: { kind: "manual.commit" } });
  }
  await buffer.commit(); // (4)
  await new Promise((resolve) => setTimeout(resolve, 0));
  console.log(`phone heard: ${heard.join(" | ")}`);
  conversation.close();
  return { heard, events: conversation.events() };
}

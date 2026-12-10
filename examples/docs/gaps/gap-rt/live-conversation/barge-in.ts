// Live conversation, complex example: barge-in on a conference call. A caller asks about an order;
// while the agent is still working on the answer, a supervisor talks over it. The agent's turn is
// interrupted and never reaches the line; the supervisor's correction is answered instead, with a
// tool call, spoken to both people, judged against a latency budget, then rebuilt from the recorded
// events and scored.
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  buildRealtimeReplay,
  createLiveConversation,
  createLoopbackRealtimeTransportPair,
  createOmegaOpenAISpeechProvider,
  createProviderFromModel,
  createRealtimeLatencyGovernor,
  scoreMediaQuality,
  tool,
  type InteractionParticipant,
  type RealtimeTurnResult,
  type VoiceStageSample
} from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's status and refund state by its number.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) =>
    ({ orderId, status: "cancelled", refund: "issued" })
});

const member = (id: string, kind: "human" | "agent"): InteractionParticipant => ({
  id,
  kind,
  displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
});

export async function main(options: { clock?: () => number; model?: string } = {}) {
  const clock = options.clock ?? Date.now;
  const model = options.model ?? process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini";
  const desk = new OmegaRealtimeSession({ // (1)
    agent: {
      id: "desk",
      name: "Order desk",
      instructions: "Check the order with lookup_order, then answer in one sentence.",
      model,
      tools: ["lookup_order"]
    },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel(model)),
      tools: new ToolRegistry().register(lookupOrder)
    }),
    sessionId: "conference-7"
  });
  const speech = createOmegaOpenAISpeechProvider({ // (2)
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY ?? ""
  });
  const [agentSide, line] = createLoopbackRealtimeTransportPair(); // (3)
  const onTheLine: string[] = [];
  line.onReceive((frame) => onTheLine.push(new TextDecoder().decode(frame.data)));
  await line.negotiate({});

  const spoken = new Map<string, Uint8Array>();
  const conversation = createLiveConversation({
    transport: agentSide,
    agentId: "desk",
    conversationId: "conference-7",
    clock,
    need: { needsAudio: true }, // (1)
    participants: [
      member("caller", "human"),
      member("supervisor", "human"),
      member("desk", "agent")
    ],
    governor: createRealtimeLatencyGovernor({ // (2)
      mouthToEarMs: 1_500,
      perStageMs: { llm: 600, tts: 300 },
      degradeModel: "groq:openai/gpt-oss-120b"
    }),
    agentTurn: async ({ input }) => { // (3)
      await desk.appendInput(input);
      const llmStart = clock();
      let turn: RealtimeTurnResult;
      try {
        turn = await desk.commitTurn();
      } catch {
        return { text: "" }; // (4)
      }
      const text = String(turn.output.content);
      const llmMs = clock() - llmStart;
      const ttsStart = clock();
      const audio = await speech.synthesize({ text, format: "wav" });
      const stageSamples: VoiceStageSample[] = [
        { stage: "llm", elapsedMs: llmMs },
        { stage: "tts", elapsedMs: clock() - ttsStart }
      ];
      const audioAttachmentRef = `tts-${spoken.size + 1}`;
      spoken.set(audioAttachmentRef, audio.audio); // (5)
      return { text, audioAttachmentRef, stageSamples };
    },
    humanEndpoint: (participantId, frame) => { // (6)
      const ref = frame.audioAttachmentRef ?? "";
      const audio = `${frame.fidelity} ${ref}, ${spoken.get(ref)?.byteLength ?? 0} bytes`;
      console.log(`${participantId} hears (${audio}): ${frame.partialTranscript}`);
    }
  });
  conversation.on((event) => {
    if (event.type !== "barge_in") return;
    void desk.interrupt({ source: "user", reason: "barge_in" }); // (7)
  });
  await conversation.connect();

  const say = (fromId: string, sequence: number, text?: string, probability?: number) =>
    conversation.ingestSignal({
      fromId,
      sequence,
      signal: text !== undefined
        ? { kind: "transcript.partial", text }
        : probability !== undefined ? { kind: "speech", probability } : { kind: "manual.commit" }
    });
  const asking = say("caller", 1, "Where is order 88"); // (1)
  while (desk.status !== "responding") await new Promise((resolve) => setTimeout(resolve, 5));
  await say("supervisor", 1, undefined, 0.93); // (2)
  await asking;
  await say("supervisor", 2, "Order 88 was cancelled this morning. Confirm the refund.");
  await say("supervisor", 3); // (3)
  await conversation.flush();

  console.log(`events: ${conversation.events().map((event) => event.type).join(", ")}`);
  const latency = conversation.events().find((event) => event.type === "latency_decision");
  if (latency?.type === "latency_decision") {
    const { kind, offendingStage: stage, offendingStageMs: ms } = latency.decision;
    const cap = latency.decision.offendingStageBudgetMs;
    console.log(`latency: ${kind}, ${stage} ${ms} ms over ${cap} ms`);
    console.log(`next turn should use: ${latency.decision.recommendedModel}`);
  }
  console.log(`on the line: ${onTheLine.join(" | ")}`);

  const replay = buildRealtimeReplay(await desk.events(), desk.sessionId); // (1)
  for (const turn of replay.turns) {
    const said = turn.responseDeltas.map((delta) => delta.textDelta ?? "").join("");
    console.log(`turn ${turn.turnIndex}: ${turn.interrupted ? "interrupted" : said}`);
  }
  const quality = scoreMediaQuality(conversation.events()); // (2)
  const { begun, committed, rolledBack } = quality.speculationHitRate;
  console.log(`speculations: ${begun} begun, ${committed} committed, ${rolledBack} rolled back`);
  const bargeIns = quality.bargeInCorrectness;
  console.log(`barge-ins handled: ${bargeIns.correct} of ${bargeIns.total}`);
  conversation.close();
  await desk.close("call ended");
  return { conversation, replay, quality, onTheLine, spoken };
}

if (process.argv[1] === import.meta.filename) await main();

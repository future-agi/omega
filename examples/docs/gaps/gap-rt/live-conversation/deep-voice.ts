// Live conversation: the deep voice pipeline. On a partial transcript it starts the agent's answer
// early; on the final transcript it keeps that answer when the caller said what it expected, or
// throws it away when they changed course. A slow turn switches the next run to a faster model.
import {
  createDeepVoicePipeline,
  createLoopbackRealtimeTransportPair,
  createOmegaOpenAISpeechProvider,
  runAgent,
  type InteractionParticipant
} from "@omega/core";

const member = (id: string, kind: "human" | "agent"): InteractionParticipant => ({
  id,
  kind,
  displayName: id,
  permissions: { canSpeak: true, canHear: true, canAddress: true }
});

export async function main(options: { clock?: () => number } = {}) {
  const clock = options.clock ?? Date.now;
  const [agentSide] = createLoopbackRealtimeTransportPair();
  const models: string[] = [];
  const pipeline = createDeepVoicePipeline({
    speech: createOmegaOpenAISpeechProvider({ // (1)
      baseUrl: "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY ?? ""
    }),
    run: async (transcript, { signal, degraded, recommendedModel }) => { // (2)
      const model = degraded && recommendedModel ? recommendedModel : "openai:gpt-4o-mini";
      models.push(model);
      const agent = { name: "Store", instructions: "Answer in one short sentence.", model };
      const result = await runAgent(agent, transcript, signal ? { run: { signal } } : {});
      return String(result.content);
    },
    transport: agentSide,
    latencySlo: { // (3)
      mouthToEarMs: 900,
      perStageMs: { llm: 500, tts: 300 },
      degradeModel: "groq:openai/gpt-oss-120b"
    },
    participants: [member("caller", "human"), member("partner", "human"), member("store", "agent")],
    agentId: "store",
    clock,
    idFactory: () => "t", // (4)
    sessionId: "speakerphone"
  });

  const t0 = clock();
  await pipeline.speculate({ text: "What time do you close", predictedEndAt: t0 + 600 }); // (5)
  const first = await pipeline.finalize({
    text: "What time do you close today?",
    actualEndAt: t0 + 700
  });
  const t1 = clock();
  await pipeline.speculate({ text: "Can I return a", predictedEndAt: t1 + 400 });
  const second = await pipeline.finalize({ // (6)
    text: "Do you sell gift cards?",
    actualEndAt: t1 + 500
  });

  for (const [n, turn] of [first, second].entries()) {
    const ms = turn.effectiveLatencyMs;
    const early = ms !== undefined ? `, effective latency ${ms} ms` : "";
    console.log(`turn ${n + 1} on ${models[n]}: ${turn.status}${early}`);
    const to = turn.deliveredTo.join(", ") || "nobody";
    console.log(`  said: ${turn.committedResponse ?? "(nothing)"} to ${to}`);
    const { kind, offendingStage, offendingStageMs } = turn.latencyDecision;
    const over = offendingStage ? ` (${offendingStage} took ${offendingStageMs} ms)` : "";
    console.log(`  latency: ${kind}${over}; next turn degraded: ${turn.degradeNextTurn}`);
  }
  pipeline.close();
  return { first, second, models };
}

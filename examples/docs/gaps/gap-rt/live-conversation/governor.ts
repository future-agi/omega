// Live conversation: the latency governor. It sums one turn's stage timings, checks each
// stage's cap and the mouth-to-ear total, and says PASS, DEGRADE or BREACH for that turn.
import { createRealtimeLatencyGovernor, type VoiceStageSample } from "@omega/core";

const turn = (capture: number, stt: number, llm: number, tts: number, playback: number) =>
  [
    { stage: "capture", elapsedMs: capture },
    { stage: "stt", elapsedMs: stt },
    { stage: "llm", elapsedMs: llm },
    { stage: "tts", elapsedMs: tts },
    { stage: "playback", elapsedMs: playback }
  ] satisfies VoiceStageSample[];

export async function main() {
  const governor = createRealtimeLatencyGovernor({
    mouthToEarMs: 1_200, // (1)
    perStageMs: { stt: 300, llm: 700, tts: 250 }, // (2)
    degradeModel: "groq:openai/gpt-oss-120b" // (3)
  });
  const turns = {
    "quick answer": turn(40, 210, 520, 180, 60),
    "slow model": turn(40, 220, 820, 90, 30),
    "slow everything": turn(60, 420, 650, 240, 80)
  };
  for (const [label, samples] of Object.entries(turns)) {
    const decision = governor.evaluate(samples);
    const stage = decision.offendingStage;
    const { offendingStageMs: ms, offendingStageBudgetMs: cap } = decision;
    const over = stage ? `, ${stage} ${ms}/${cap} ms` : "";
    const next = decision.recommendedModel ? `, next: ${decision.recommendedModel}` : "";
    console.log(`${label}: ${decision.kind} at ${decision.totalMs} ms${over}${next}`);
  }
  return governor;
}

if (process.argv[1] === import.meta.filename) await main();

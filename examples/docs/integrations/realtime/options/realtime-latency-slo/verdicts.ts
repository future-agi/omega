// RealtimeLatencySlo: mouthToEarMs, perStageMs and degradeModel, and the verdict each turn gets.
import { createRealtimeLatencyGovernor, type VoiceStageSample } from "@omega/core";

export async function main() {
  const governor = createRealtimeLatencyGovernor({
    mouthToEarMs: 1500, // (1)
    perStageMs: { stt: 300, llm: 800, tts: 300 }, // (2)
    degradeModel: "openai:gpt-4o-mini" // (3)
  });
  const turn = (stt: number, llm: number, tts: number): VoiceStageSample[] => [
    { stage: "stt", elapsedMs: stt },
    { stage: "llm", elapsedMs: llm },
    { stage: "tts", elapsedMs: tts }
  ];
  const turns: Record<string, VoiceStageSample[]> = {
    "on budget": turn(180, 650, 240),
    "slow model": turn(180, 950, 240),
    "two slow stages": turn(350, 900, 100),
    "over the total": [{ stage: "capture", elapsedMs: 400 }, ...turn(290, 790, 290)],
    "llm in two parts": [{ stage: "llm", elapsedMs: 500 }, { stage: "llm", elapsedMs: 400 }]
  };
  for (const [name, samples] of Object.entries(turns)) {
    const d = governor.evaluate(samples); // (4)
    const stage = d.offendingStage === undefined
      ? ""
      : `, ${d.offendingStage} ${d.offendingStageMs} > ${d.offendingStageBudgetMs}`;
    const model = d.recommendedModel !== undefined ? `, switch to ${d.recommendedModel}` : "";
    console.log(`${name.padEnd(17)} ${d.kind.padEnd(7)} total ${d.totalMs} ms${stage}${model}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();

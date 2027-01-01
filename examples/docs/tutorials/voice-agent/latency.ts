// Voice agent tutorial, step 3: hold each turn to a latency budget, and answer on another model
// after a slow turn.
import { runOmegaVoiceTurn, type RealtimeLatencySlo } from "@future-agi/omega-core";
import { answer, branchLine } from "./branch-desk.ts";
import { HEAR, SPEAK, createSpeech } from "./voice-turn.ts";

export const BUDGET: RealtimeLatencySlo = {
  mouthToEarMs: 1500, // (1)
  perStageMs: { stt: 300, llm: 800, tts: 300 }, // (2)
  degradeModel: "groq:openai/gpt-oss-120b" // (3)
};

export function createCallLine({ speech = createSpeech(), clock = Date.now } = {}) {
  let model = branchLine.model;
  return {
    async takeTurn(audio: Uint8Array) {
      const answeredBy = model;
      const turn = await runOmegaVoiceTurn({
        speech,
        audio,
        transcribe: HEAR,
        synthesize: SPEAK,
        run: async (transcript, { signal }) => {
          const result = await answer(transcript, { model, ...(signal ? { signal } : {}) });
          return String(result.content);
        },
        latencySlo: BUDGET,
        clock // (4)
      });
      const verdict = turn.latencyDecision!;
      if (verdict.kind !== "PASS" && verdict.recommendedModel !== undefined) {
        model = verdict.recommendedModel; // (5)
      }
      return { turn, verdict, answeredBy };
    }
  };
}

export async function main(calls: readonly Uint8Array[], clock: () => number = Date.now) {
  const line = createCallLine({ clock });
  const turns = [];
  for (const audio of calls) {
    const { turn, verdict, answeredBy } = await line.takeTurn(audio);
    const { offendingStage: stage, offendingStageMs: took, offendingStageBudgetMs: cap } = verdict;
    const slow = stage === undefined ? "" : `, ${stage} ${took} ms > ${cap} ms`;
    console.log(`${answeredBy}: ${verdict.kind}, ${verdict.totalMs} ms${slow}`);
    console.log(`  said: ${turn.responseText}`);
    turns.push({ turn, verdict, answeredBy });
  }
  return turns;
}

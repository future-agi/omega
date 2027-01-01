// Challenge 2 of the voice agent tutorial: a streamed turn takes no timings of its own, so time its
// stage events yourself and ask the latency governor for a verdict.
import {
  createRealtimeLatencyGovernor,
  streamOmegaVoiceTurn,
  type VoiceStageSample
} from "@future-agi/omega-core";
import { answer } from "../branch-desk.ts";
import { BUDGET } from "../latency.ts";
import { HEAR, SPEAK, createSpeech } from "../voice-turn.ts";

const STAGE_STARTS = {
  "voice.transcription.started": "stt",
  "voice.response.started": "llm",
  "voice.synthesis.started": "tts"
} as const;
const STAGE_ENDS = [
  "voice.transcription.completed",
  "voice.response.completed",
  "voice.synthesis.completed"
];

export async function main(audio: Uint8Array, clock: () => number = Date.now) {
  const samples: VoiceStageSample[] = [];
  let open: { stage: VoiceStageSample["stage"]; startedAt: number } | undefined;
  for await (const event of streamOmegaVoiceTurn({
    speech: createSpeech(),
    audio,
    transcribe: HEAR,
    synthesize: SPEAK,
    run: async (transcript, { onModelStreamEvent }) =>
      String((await answer(transcript, onModelStreamEvent ? { onModelStreamEvent } : {})).content)
  })) {
    if (event.kind in STAGE_STARTS) {
      open = { stage: STAGE_STARTS[event.kind as keyof typeof STAGE_STARTS], startedAt: clock() };
    } else if (STAGE_ENDS.includes(event.kind) && open !== undefined) {
      samples.push({ stage: open.stage, elapsedMs: clock() - open.startedAt });
      open = undefined;
    }
  }
  const verdict = createRealtimeLatencyGovernor(BUDGET).evaluate(samples);
  console.log(`${verdict.kind}: ${samples.map((s) => `${s.stage} ${s.elapsedMs} ms`).join(", ")}`);
  return verdict;
}

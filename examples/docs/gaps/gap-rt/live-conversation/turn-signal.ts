// Live conversation: the turn detector on its own. `evaluateRealtimeTurnSignal` is a pure function:
// pass it each signal with the state it returned last time, and it says what to do.
import {
  evaluateRealtimeTurnSignal,
  type RealtimeTurnSignal,
  type RealtimeTurnSignalDetectorState
} from "@omega/core";

export async function main() {
  const turnHandling = {
    turnDetection: { mode: "vad" as const, minSpeechMs: 200, minSilenceMs: 400 }
  };
  const levels: RealtimeTurnSignal[] = [0.8, 0.9, 0.85, 0.1, 0.05].map((level, i) => ({
    kind: "audio_level",
    audioLevel: level,
    timestampMs: [0, 150, 300, 450, 900][i]!
  }));
  let state: RealtimeTurnSignalDetectorState | undefined;
  for (const signal of levels) {
    const context = { pendingInputCount: 1, turnHandling, ...(state ? { state } : {}) }; // (1)
    const evaluation = evaluateRealtimeTurnSignal(signal, context);
    state = evaluation.state; // (2)
    const actions = evaluation.actions.map((a) => `${a.kind} (${a.reason})`).join(", ") || "-";
    console.log(`t=${signal.timestampMs} level ${signal.audioLevel}: ${actions}`);
  }
  const overTalk = evaluateRealtimeTurnSignal( // (3)
    { kind: "audio_level", audioLevel: 0.8, timestampMs: 1_200 },
    { activeResponse: true, turnHandling }
  );
  console.log(`while answering, level 0.8: ${overTalk.actions.map((a) => a.kind).join(", ")}`);
  return { state, overTalk };
}

if (process.argv[1] === import.meta.filename) await main();

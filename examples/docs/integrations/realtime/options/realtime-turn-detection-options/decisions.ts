// RealtimeTurnDetectionOptions and RealtimeInterruptionOptions: what the turn detector decides
// for a sequence of signals, in each mode. evaluateRealtimeTurnSignal is what a session runs on
// each signal; calling it directly shows the decision without a model.
import {
  evaluateRealtimeTurnSignal,
  type RealtimeTurnHandlingOptions,
  type RealtimeTurnSignal,
  type RealtimeTurnSignalDetectorState
} from "@omega/core";

type Case = {
  readonly turnHandling: RealtimeTurnHandlingOptions;
  readonly signals: readonly RealtimeTurnSignal[];
  readonly pendingInputCount?: number;
  readonly activeResponse?: boolean;
};

const vad = { turnDetection: { mode: "vad" } } as const;
export const CASES: Record<string, Case> = {
  "vad: speech, then 500 ms silence": {
    turnHandling: vad, // (1)
    pendingInputCount: 1,
    signals: [
      { kind: "speech", timestampMs: 0 },
      { kind: "speech", timestampMs: 300 },
      { kind: "silence", timestampMs: 400 },
      { kind: "silence", timestampMs: 900 }
    ]
  },
  "vad: a 100 ms blip": {
    turnHandling: vad,
    pendingInputCount: 1,
    signals: [
      { kind: "audio_level", audioLevel: 0.9, timestampMs: 0 },
      { kind: "audio_level", audioLevel: 0.9, timestampMs: 100 },
      { kind: "audio_level", audioLevel: 0.1, timestampMs: 900 } // (2)
    ]
  },
  "vad: talking for 31 s": {
    turnHandling: vad,
    pendingInputCount: 1,
    signals: [{ kind: "speech", timestampMs: 0 }, { kind: "speech", timestampMs: 31_000 }] // (3)
  },
  "vad: quieter speech threshold": {
    turnHandling: { turnDetection: { mode: "vad", speechProbabilityThreshold: 0.95 } }, // (4)
    pendingInputCount: 1,
    signals: [
      { kind: "audio_level", audioLevel: 0.9, timestampMs: 0 },
      { kind: "audio_level", audioLevel: 0.9, timestampMs: 400 },
      { kind: "audio_level", audioLevel: 0.1, timestampMs: 1_000 }
    ]
  },
  "vad: commit on final transcript": {
    turnHandling: { turnDetection: { mode: "vad", commitOnFinalTranscript: true } }, // (5)
    signals: [{ kind: "transcript.final", text: "Book a table." }]
  },
  "stt: a final transcript": {
    turnHandling: { turnDetection: { mode: "stt" } }, // (6)
    signals: [{ kind: "transcript.final", text: "Book a table for two." }]
  },
  "stt: appendTranscript off": {
    turnHandling: { turnDetection: { mode: "stt", appendTranscript: false } }, // (7)
    signals: [{ kind: "transcript.final", text: "Book a table for two." }]
  },
  "manual: transcript, then commit": {
    turnHandling: { turnDetection: { mode: "manual" } }, // (8)
    signals: [{ kind: "transcript.final", text: "Book a table." }, { kind: "manual.commit" }]
  },
  "speech during a response": {
    turnHandling: vad,
    activeResponse: true, // (9)
    signals: [{ kind: "speech", probability: 0.8 }]
  },
  "same, interruption off": {
    turnHandling: { ...vad, interruption: { enabled: false } },
    activeResponse: true,
    signals: [{ kind: "speech", probability: 0.8 }]
  }
};

export async function main() {
  for (const [name, testCase] of Object.entries(CASES)) {
    const { turnHandling, signals, pendingInputCount = 0, activeResponse } = testCase;
    let state: RealtimeTurnSignalDetectorState | undefined;
    let pending = pendingInputCount;
    const actions: string[] = [];
    for (const signal of signals) {
      const evaluation = evaluateRealtimeTurnSignal(signal, {
        turnHandling,
        pendingInputCount: pending,
        ...(activeResponse !== undefined ? { activeResponse } : {}),
        ...(state !== undefined ? { state } : {})
      });
      state = evaluation.state; // (10)
      for (const action of evaluation.actions) {
        actions.push(`${action.kind} (${action.reason})`);
        if (action.kind === "append_transcript") pending += 1;
      }
    }
    console.log(`${name.padEnd(32)} ${actions.length > 0 ? actions.join(", ") : "nothing"}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();

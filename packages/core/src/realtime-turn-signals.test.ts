import { describe, expect, it } from "vitest";
import {
  evaluateRealtimeTurnSignal,
  type RealtimeTurnSignal,
  type RealtimeTurnSignalContext,
  type RealtimeTurnSignalDetectorState,
  type RealtimeTurnSignalHandlingOptions,
} from "./realtime-turn-signals.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a speech signal at a given timestamp with optional probability. */
function speechSignal(timestampMs: number, probability?: number): RealtimeTurnSignal {
  return { kind: "speech", timestampMs, ...(probability !== undefined ? { probability } : {}) };
}

/** Build a silence signal at a given timestamp. */
function silenceSignal(timestampMs: number, probability?: number): RealtimeTurnSignal {
  return { kind: "silence", timestampMs, ...(probability !== undefined ? { probability } : {}) };
}

/** Thread a sequence of signals through the evaluator, returning all evaluations. */
function runSequence(
  signals: RealtimeTurnSignal[],
  baseContext: Omit<RealtimeTurnSignalContext, "state"> = {}
) {
  let state: RealtimeTurnSignalDetectorState | undefined = undefined;
  const results = signals.map((signal) => {
    const ctx: RealtimeTurnSignalContext = {
      ...baseContext,
      ...(state !== undefined ? { state } : {}),
    };
    const evaluation = evaluateRealtimeTurnSignal(signal, ctx);
    state = evaluation.state;
    return evaluation;
  });
  return results;
}

/** Return the action kinds from the last evaluation in a sequence. */
function lastActions(evaluations: ReturnType<typeof evaluateRealtimeTurnSignal>[]) {
  const last = evaluations[evaluations.length - 1];
  if (last === undefined) return [];
  return last.actions.map((a) => a.kind);
}

/** VAD mode context with configurable thresholds. */
function vadContext(
  overrides: Partial<{
    minSpeechMs: number;
    minSilenceMs: number;
    maxTurnMs: number;
    interruptProbabilityThreshold: number;
    activeResponse: boolean;
    pendingInputCount: number;
    mode: "vad" | "stt" | "realtime_llm" | "custom";
    commitOnFinalTranscript: boolean;
  }> = {}
): Omit<RealtimeTurnSignalContext, "state"> {
  const {
    minSpeechMs = 160,
    minSilenceMs = 480,
    maxTurnMs = 30_000,
    interruptProbabilityThreshold,
    activeResponse = false,
    pendingInputCount = 1,
    mode = "vad",
    commitOnFinalTranscript,
  } = overrides;

  const turnHandling: RealtimeTurnSignalHandlingOptions = {
    turnDetection: {
      mode,
      minSpeechMs,
      minSilenceMs,
      maxTurnMs,
      ...(interruptProbabilityThreshold !== undefined
        ? { interruptProbabilityThreshold }
        : {}),
      ...(commitOnFinalTranscript !== undefined ? { commitOnFinalTranscript } : {}),
    },
  };

  return { activeResponse, pendingInputCount, turnHandling };
}

// ---------------------------------------------------------------------------
// 1. commit_turn threshold tests
// ---------------------------------------------------------------------------

describe("commit_turn — speech→silence threshold logic", () => {
  // Default thresholds: minSpeechMs=160, minSilenceMs=480

  it("fires commit_turn when speechDurationMs >= minSpeechMs AND silenceDurationMs >= minSilenceMs (both exactly at threshold)", () => {
    // Speech: t=0 → t=160 (duration=160, exactly at threshold)
    // Silence: t=160 → t=640 (silence=480, exactly at threshold)
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(160),  // lastSpeechAtMs=160, speechStarted=0, duration=160
      silenceSignal(640), // silenceDuration = 640-160 = 480, exactly at threshold
    ];
    const evals = runSequence(signals, vadContext());
    expect(lastActions(evals)).toContain("commit_turn");
    const last = evals[evals.length - 1]!;
    const commitAction = last.actions.find((a) => a.kind === "commit_turn");
    expect(commitAction?.reason).toBe("speech_then_silence");
  });

  it("does NOT fire commit_turn when silence is just below minSilenceMs (negative boundary)", () => {
    // Speech: t=0 → t=200 (duration=200, above minSpeechMs=160)
    // Silence: t=200 → t=679 (silenceDuration=479, one ms below threshold of 480)
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(200),  // lastSpeechAtMs=200
      silenceSignal(679), // 679-200=479 < 480
    ];
    const evals = runSequence(signals, vadContext());
    expect(lastActions(evals)).not.toContain("commit_turn");
  });

  it("does NOT fire commit_turn when speech is just below minSpeechMs (negative boundary)", () => {
    // Speech: t=0 → t=159 (duration=159, one ms below threshold of 160)
    // Silence: long enough at t=800 (800-159=641 > 480)
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(159),  // speechDuration = 159-0 = 159 < 160
      silenceSignal(800), // silenceDuration = 800-159 = 641 >= 480, but speechDuration too short
    ];
    const evals = runSequence(signals, vadContext());
    expect(lastActions(evals)).not.toContain("commit_turn");
  });

  it("fires commit_turn well above both thresholds", () => {
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(500),  // speechDuration=500 >> minSpeechMs=160
      silenceSignal(1500), // silenceDuration=1500-500=1000 >> minSilenceMs=480
    ];
    const evals = runSequence(signals, vadContext());
    expect(lastActions(evals)).toContain("commit_turn");
  });

  it("does NOT fire commit_turn when activeResponse is true (canCommit is false)", () => {
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(200),
      silenceSignal(800),
    ];
    const evals = runSequence(signals, vadContext({ activeResponse: true }));
    expect(lastActions(evals)).not.toContain("commit_turn");
  });

  it("does NOT fire commit_turn when pendingInputCount is 0 (canCommit is false)", () => {
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(200),
      silenceSignal(800),
    ];
    const evals = runSequence(signals, vadContext({ pendingInputCount: 0 }));
    expect(lastActions(evals)).not.toContain("commit_turn");
  });

  it("does NOT fire commit_turn in manual mode even with thresholds met", () => {
    // manual mode doesn't use the speech/silence path
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(200),
      silenceSignal(800),
    ];
    const ctx: Omit<RealtimeTurnSignalContext, "state"> = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: { mode: "manual", minSpeechMs: 160, minSilenceMs: 480 },
      },
    };
    const evals = runSequence(signals, ctx);
    expect(lastActions(evals)).not.toContain("commit_turn");
  });
});

// ---------------------------------------------------------------------------
// 2. interrupt_response (barge-in) threshold tests
// ---------------------------------------------------------------------------

describe("interrupt_response — barge-in threshold logic", () => {
  // Default interruptThreshold = max(0.72, speechThreshold=0.55) = 0.72

  it("fires interrupt_response when activeResponse=true AND probability >= interruptThreshold (at threshold boundary)", () => {
    // Use explicit threshold of 0.72, probability exactly 0.72
    const signal: RealtimeTurnSignal = {
      kind: "speech",
      timestampMs: 100,
      probability: 0.72,
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: true,
      pendingInputCount: 0,
      turnHandling: {
        turnDetection: { mode: "vad", interruptProbabilityThreshold: 0.72 },
        interruption: { enabled: true },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    const actions = result.actions.map((a) => a.kind);
    expect(actions).toContain("interrupt_response");
    const interruptAction = result.actions.find((a) => a.kind === "interrupt_response");
    expect(interruptAction?.reason).toBe("speaker_started_during_response");
    expect(interruptAction?.confidence).toBe(0.72);
  });

  it("does NOT fire interrupt_response when probability is just below interruptThreshold (negative boundary)", () => {
    const signal: RealtimeTurnSignal = {
      kind: "speech",
      timestampMs: 100,
      probability: 0.71, // below threshold of 0.72
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: true,
      pendingInputCount: 0,
      turnHandling: {
        turnDetection: { mode: "vad", interruptProbabilityThreshold: 0.72 },
        interruption: { enabled: true },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).not.toContain("interrupt_response");
  });

  it("does NOT fire interrupt_response when activeResponse is false, even with high probability", () => {
    const signal: RealtimeTurnSignal = {
      kind: "speech",
      timestampMs: 100,
      probability: 1.0,
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: { mode: "vad", interruptProbabilityThreshold: 0.72 },
        interruption: { enabled: true },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).not.toContain("interrupt_response");
  });

  it("does NOT fire interrupt_response when interruption is disabled, even with high probability", () => {
    const signal: RealtimeTurnSignal = {
      kind: "speech",
      timestampMs: 100,
      probability: 1.0,
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: true,
      pendingInputCount: 0,
      turnHandling: {
        turnDetection: { mode: "vad" },
        interruption: { enabled: false },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).not.toContain("interrupt_response");
  });

  it("fires interrupt_response for interruption kind signal above threshold", () => {
    const signal: RealtimeTurnSignal = {
      kind: "interruption",
      timestampMs: 100,
      probability: 0.9,
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: true,
      pendingInputCount: 0,
      turnHandling: {
        turnDetection: { mode: "vad", interruptProbabilityThreshold: 0.72 },
        interruption: { enabled: true },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).toContain("interrupt_response");
  });

  it("fires interrupt_response via status='responding' (alternate activeResponse detection)", () => {
    const signal: RealtimeTurnSignal = {
      kind: "speech",
      timestampMs: 100,
      probability: 0.9,
    };
    const ctx: RealtimeTurnSignalContext = {
      status: "responding",
      pendingInputCount: 0,
      turnHandling: {
        turnDetection: { mode: "vad", interruptProbabilityThreshold: 0.72 },
        interruption: { enabled: true },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).toContain("interrupt_response");
  });

  it("uses audioLevel as fallback probability for barge-in when probability is absent", () => {
    // audioLevel >= interruptThreshold should trigger
    const signal: RealtimeTurnSignal = {
      kind: "audio_level",
      timestampMs: 100,
      audioLevel: 0.85, // above default 0.72
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: true,
      pendingInputCount: 0,
      turnHandling: {
        turnDetection: { mode: "vad" },
        interruption: { enabled: true },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    // audio_level with high audioLevel = isSpeech when above speechThreshold (0.55)
    // AND probability (=audioLevel=0.85) >= interruptThreshold (0.72)
    expect(result.actions.map((a) => a.kind)).toContain("interrupt_response");
  });
});

// ---------------------------------------------------------------------------
// 3. max-turn-age and final-transcript commit paths
// ---------------------------------------------------------------------------

describe("commit_turn — max_turn_age path", () => {
  it("fires commit_turn when turnAgeMs >= maxTurnMs in vad mode", () => {
    // Speech starts at t=0, silence at t=500 (short silence, below minSilenceMs=480 would work, use shorter)
    // But turnAge = 500 - 0 = 500, maxTurnMs set to 400
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(100),  // lastSpeechAtMs=100, speechStartedAtMs=0
      silenceSignal(500), // turnAge=500 >= maxTurnMs=400, silence=500-100=400 < minSilenceMs=480
    ];
    const ctx = vadContext({ maxTurnMs: 400, minSilenceMs: 480 });
    const evals = runSequence(signals, ctx);
    const last = evals[evals.length - 1]!;
    const actions = last.actions.map((a) => a.kind);
    expect(actions).toContain("commit_turn");
    const commitAction = last.actions.find((a) => a.kind === "commit_turn");
    expect(commitAction?.reason).toBe("max_turn_age");
  });

  it("does NOT fire max_turn_age commit in manual mode", () => {
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(100),
      silenceSignal(500),
    ];
    const ctx: Omit<RealtimeTurnSignalContext, "state"> = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: { mode: "manual", maxTurnMs: 400 },
      },
    };
    const evals = runSequence(signals, ctx);
    expect(lastActions(evals)).not.toContain("commit_turn");
  });

  it("does NOT fire max_turn_age commit when maxTurnMs is 0", () => {
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(100),
      silenceSignal(999_999),
    ];
    const ctx = vadContext({ maxTurnMs: 0, minSilenceMs: 999_999 });
    const evals = runSequence(signals, ctx);
    expect(lastActions(evals)).not.toContain("commit_turn");
  });
});

describe("commit_turn — final_transcript path", () => {
  it("fires commit_turn on transcript.final with commitOnFinalTranscript=true", () => {
    const signal: RealtimeTurnSignal = {
      kind: "transcript.final",
      timestampMs: 500,
      text: "hello world",
      final: true,
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: { mode: "vad", commitOnFinalTranscript: true },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    const actions = result.actions.map((a) => a.kind);
    expect(actions).toContain("commit_turn");
    const commitAction = result.actions.find((a) => a.kind === "commit_turn");
    expect(commitAction?.reason).toBe("final_transcript");
  });

  it("fires commit_turn on transcript.final when mode=stt (even without commitOnFinalTranscript)", () => {
    const signal: RealtimeTurnSignal = {
      kind: "transcript.final",
      timestampMs: 500,
      text: "hello world",
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: { mode: "stt" },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).toContain("commit_turn");
    expect(result.actions.find((a) => a.kind === "commit_turn")?.reason).toBe("final_transcript");
  });

  it("fires commit_turn on transcript.final when mode=realtime_llm", () => {
    const signal: RealtimeTurnSignal = {
      kind: "transcript.final",
      timestampMs: 500,
      text: "hello",
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: { mode: "realtime_llm" },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).toContain("commit_turn");
  });

  it("does NOT fire commit_turn on transcript.final when mode=vad and commitOnFinalTranscript is absent", () => {
    const signal: RealtimeTurnSignal = {
      kind: "transcript.final",
      timestampMs: 500,
      text: "hello world",
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: { mode: "vad" },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    // commit_turn via final_transcript should NOT fire (commitOnFinalTranscript defaults false for vad)
    const commitActions = result.actions.filter((a) => a.kind === "commit_turn" && a.reason === "final_transcript");
    expect(commitActions).toHaveLength(0);
  });

  it("fires append_transcript action alongside commit_turn when text is present", () => {
    const signal: RealtimeTurnSignal = {
      kind: "transcript.final",
      timestampMs: 500,
      text: "hello world",
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: {
        turnDetection: { mode: "stt", appendTranscript: true },
      },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    const kinds = result.actions.map((a) => a.kind);
    expect(kinds).toContain("append_transcript");
    expect(kinds).toContain("commit_turn");
  });
});

describe("commit_turn — manual.commit path", () => {
  it("fires commit_turn on manual.commit signal when canCommit is true", () => {
    const signal: RealtimeTurnSignal = {
      kind: "manual.commit",
      timestampMs: 300,
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: false,
      pendingInputCount: 1,
      turnHandling: { turnDetection: { mode: "manual" } },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).toContain("commit_turn");
    expect(result.actions.find((a) => a.kind === "commit_turn")?.reason).toBe("manual_signal");
  });

  it("does NOT fire commit_turn on manual.commit when activeResponse=true", () => {
    const signal: RealtimeTurnSignal = {
      kind: "manual.commit",
      timestampMs: 300,
    };
    const ctx: RealtimeTurnSignalContext = {
      activeResponse: true,
      pendingInputCount: 1,
      turnHandling: { turnDetection: { mode: "manual" } },
    };
    const result = evaluateRealtimeTurnSignal(signal, ctx);
    expect(result.actions.map((a) => a.kind)).not.toContain("commit_turn");
  });
});

// ---------------------------------------------------------------------------
// 4. Determinism / state threading
// ---------------------------------------------------------------------------

describe("determinism — identical input sequences produce identical output", () => {
  it("replaying the same speech→silence sequence yields the same action sequence", () => {
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(200),
      silenceSignal(800),
    ];
    const ctx = vadContext({ minSpeechMs: 160, minSilenceMs: 480 });

    const run1 = runSequence(signals, ctx).map((e) => ({
      actions: e.actions.map((a) => ({ kind: a.kind, reason: a.reason })),
      isSpeech: e.evidence["isSpeech"],
      isSilence: e.evidence["isSilence"],
    }));
    const run2 = runSequence(signals, ctx).map((e) => ({
      actions: e.actions.map((a) => ({ kind: a.kind, reason: a.reason })),
      isSpeech: e.evidence["isSpeech"],
      isSilence: e.evidence["isSilence"],
    }));

    expect(run1).toEqual(run2);
  });

  it("state threads correctly: signalCount increments with each call", () => {
    const ctx = vadContext();
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(100),
      silenceSignal(700),
    ];
    const evals = runSequence(signals, ctx);
    expect(evals[0]!.state.signalCount).toBe(1);
    expect(evals[1]!.state.signalCount).toBe(2);
    expect(evals[2]!.state.signalCount).toBe(3);
  });

  it("speechStartedAtMs is pinned to first speech signal and does not change on subsequent speech", () => {
    const ctx = vadContext();
    const signals: RealtimeTurnSignal[] = [
      speechSignal(100),
      speechSignal(200),
      speechSignal(400),
    ];
    const evals = runSequence(signals, ctx);
    // All evaluations should have speechStartedAtMs=100 (the first signal)
    for (const e of evals) {
      expect(e.state.speechStartedAtMs).toBe(100);
    }
    // lastSpeechAtMs should advance to the latest signal
    expect(evals[2]!.state.lastSpeechAtMs).toBe(400);
  });

  it("previousState matches the prior evaluation's state exactly", () => {
    const ctx = vadContext();
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      speechSignal(100),
      silenceSignal(800),
    ];
    const evals = runSequence(signals, ctx);
    // eval[1].previousState === eval[0].state
    expect(evals[1]!.previousState).toEqual(evals[0]!.state);
    // eval[2].previousState === eval[1].state
    expect(evals[2]!.previousState).toEqual(evals[1]!.state);
  });

  it("silenceStartedAtMs is set only after speech has occurred", () => {
    const ctx = vadContext();
    // Pure silence from the start (no prior speech): silenceStartedAtMs should be undefined
    const silenceOnlyEval = evaluateRealtimeTurnSignal(silenceSignal(100), ctx);
    expect(silenceOnlyEval.state.silenceStartedAtMs).toBeUndefined();

    // After speech then silence: silenceStartedAtMs should be set
    const speechEval = evaluateRealtimeTurnSignal(speechSignal(0), ctx);
    const silenceAfterSpeechEval = evaluateRealtimeTurnSignal(
      silenceSignal(200),
      { ...ctx, state: speechEval.state }
    );
    expect(silenceAfterSpeechEval.state.silenceStartedAtMs).toBe(200);
  });

  it("silenceStartedAtMs resets to undefined when a new speech signal arrives after silence", () => {
    const signals: RealtimeTurnSignal[] = [
      speechSignal(0),
      silenceSignal(200),
      speechSignal(400),  // new speech: should clear silenceStartedAtMs
    ];
    const evals = runSequence(signals, vadContext());
    // After the third signal (new speech), silenceStartedAtMs should be gone
    expect(evals[2]!.state.silenceStartedAtMs).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5. Evidence / mode fields are correctly populated
// ---------------------------------------------------------------------------

describe("evaluation metadata", () => {
  it("mode reflects the detection mode from context", () => {
    const result = evaluateRealtimeTurnSignal(speechSignal(0), vadContext({ mode: "stt" }));
    expect(result.mode).toBe("stt");
  });

  it("defaults to manual mode when no turnHandling is provided", () => {
    const result = evaluateRealtimeTurnSignal(speechSignal(0));
    expect(result.mode).toBe("manual");
  });

  it("evidence.activeResponse is true when context.activeResponse=true", () => {
    const result = evaluateRealtimeTurnSignal(speechSignal(0), { activeResponse: true });
    expect(result.evidence["activeResponse"]).toBe(true);
  });

  it("evidence.isSpeech is true for kind=speech", () => {
    const result = evaluateRealtimeTurnSignal(speechSignal(0));
    expect(result.evidence["isSpeech"]).toBe(true);
    expect(result.evidence["isSilence"]).toBe(false);
  });

  it("evidence.isSilence is true for kind=silence", () => {
    const result = evaluateRealtimeTurnSignal(silenceSignal(0));
    expect(result.evidence["isSilence"]).toBe(true);
    expect(result.evidence["isSpeech"]).toBe(false);
  });

  it("evidence thresholds reflect configured values", () => {
    const ctx = vadContext({ minSpeechMs: 200, minSilenceMs: 600, maxTurnMs: 5_000 });
    const result = evaluateRealtimeTurnSignal(speechSignal(0), ctx);
    const thresholds = result.evidence["thresholds"] as Record<string, number>;
    expect(thresholds["minSpeechMs"]).toBe(200);
    expect(thresholds["minSilenceMs"]).toBe(600);
    expect(thresholds["maxTurnMs"]).toBe(5_000);
  });
});

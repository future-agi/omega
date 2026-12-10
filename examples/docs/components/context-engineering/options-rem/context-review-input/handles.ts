// ContextReviewInput: the fields a review hands to the components you connect, and its signal.
import {
  OMEGA_EMBODIED_MEMORY_LOOP_PROTOCOL,
  RuntimeContextManager,
  type ContextEffectExecutorHandles,
  type ContextReviewInput,
  type MetacognitionPort
} from "@omega/core";

const turn: ContextReviewInput = {
  turn: 2,
  anchor: { systemPrompt: "Read the report.", goal: "Summarise the report.", constraints: [] },
  messages: [{ role: "user", content: "Summarise the report." }],
  estTokens: 50,
  recallCoverage: 0.5,
  rotSignals: [],
  repeatCount: 1,
  turnsSinceCoreProgress: 0,
  sandboxId: "run-7"
};

export async function main() {
  const seen: string[] = [];
  const executorHandles: ContextEffectExecutorHandles = {
    brain: {
      reinforce: async (id) => (seen.push(`reinforced ${id}`), true),
      decay: async () => [],
      associate: () => true
    },
    embodiment: {
      consolidateIfDue: async () => ({
        protocol: OMEGA_EMBODIED_MEMORY_LOOP_PROTOCOL,
        phase: "consolidateIfDue",
        reason: "pressure",
        promotedSemanticCount: 0,
        demotedEpisodicCount: 0
      })
    },
    distiller: {
      id: "lesson-counter",
      distill: async (episodes) => (seen.push(`distilled ${episodes.map((e) => e.id)}`), [])
    }
  };
  const metacognition: MetacognitionPort = {
    id: "confidence-judge",
    assessConfidence: async (_goal, context) => {
      seen.push(`judged "${context.lastAction}" -> "${context.lastOutcome}"`);
      return { confidence: 0.9, rationale: "On track." };
    }
  };
  const manager = new RuntimeContextManager({
    windowMax: 1_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      consolidateAtEpisodicPressure: 2,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 1
    },
    executorHandles,
    metacognition,
    metacognitionTrigger: "always"
  });

  await manager.reviewTurn({
    ...turn,
    usedMemoryIds: ["mem-42"], // (1)
    lastAction: "read_page", // (2)
    lastOutcome: "read_page: ok",
    episodicPressure: 2, // (3)
    episodesForConsolidation: [
      { id: "e1.0", content: "[ok] page 1" },
      { id: "e2.0", content: "[ok] page 2" }
    ]
  });

  const cancel = new AbortController();
  cancel.abort(new Error("The run was cancelled."));
  const cancelled = await manager
    .reviewTurn({ ...turn, signal: cancel.signal }) // (4)
    .catch((error: Error) => error.message);
  return { seen, cancelled };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

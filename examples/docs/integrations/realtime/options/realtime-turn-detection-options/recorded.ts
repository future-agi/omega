// The turn-handling fields the built-in detector does not read: they are recorded with the session
// and passed to each turn's run, for your own detector or for analysis.
import {
  OmegaRealtimeSession,
  evaluateRealtimeTurnSignal,
  type RealtimeTurnHandlingOptions
} from "@omega/core";

export const RECORDED_ONLY: RealtimeTurnHandlingOptions = {
  turnDetection: {
    mode: "vad",
    provider: "silero",
    model: "silero-vad-v5",
    metadata: { tuned: true }
  },
  endpointing: { mode: "dynamic", minDelayMs: 300, maxDelayMs: 1200 },
  interruption: {
    enabled: true, // (1)
    mode: "adaptive",
    minDurationMs: 250,
    resumeFalseInterruption: true,
    discardInputIfUninterruptible: false
  },
  preemptiveGeneration: { enabled: true },
  metadata: { profile: "call-center" }
};

export async function main() {
  const signal = { kind: "speech", probability: 0.9, timestampMs: 0 } as const;
  const context = { activeResponse: true, pendingInputCount: 0 };
  const bareHandling: RealtimeTurnHandlingOptions = { turnDetection: { mode: "vad" } };
  const withFields = evaluateRealtimeTurnSignal(signal, {
    ...context,
    turnHandling: RECORDED_ONLY
  });
  const bare = evaluateRealtimeTurnSignal(signal, { ...context, turnHandling: bareHandling });

  const session = new OmegaRealtimeSession({
    agent: { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" },
    turnHandling: RECORDED_ONLY
  });
  await session.start();
  return {
    same: JSON.stringify(withFields.actions) === JSON.stringify(bare.actions), // (2)
    recorded: (await session.events())[0]!.data.turnHandling // (3)
  };
}

// RealtimeTurnHandlingOptions on a session: turn signals from the transport append the transcript
// and commit the turn on their own, with no commit call.
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel
} from "@omega/core";

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini"))
    }),
    turnHandling: {
      turnDetection: { mode: "vad", minSpeechMs: 200, minSilenceMs: 400 }, // (1)
      endpointing: { mode: "dynamic", minDelayMs: 300, maxDelayMs: 1200 }, // (2)
      preemptiveGeneration: { enabled: false }
    }
  });
  await session.observeTurnSignal({ kind: "speech", timestampMs: 0, source: "vad" });
  await session.observeTurnSignal({ kind: "speech", timestampMs: 450, source: "vad" });
  const heard = "Is the Soma branch open?";
  await session.observeTurnSignal({ kind: "transcript.final", text: heard }); // (3)
  await session.observeTurnSignal({ kind: "silence", timestampMs: 500, source: "vad" });
  const last = { kind: "silence", timestampMs: 950, source: "vad" } as const;
  const done = await session.observeTurnSignal(last); // (4)
  return { done, events: await session.events() };
}

// RealtimeTurnSignal: what each field of a turn signal does once a session observes it. The
// detector decides on kind, probability or audioLevel, text and timestampMs; everything else is
// recorded on the realtime.turn.signal event.
import { OmegaRealtimeSession, type RealtimeTurnSignal } from "@omega/core";

export const SIGNALS: readonly RealtimeTurnSignal[] = [
  { kind: "speech", source: "silero-vad", probability: 1.4, durationMs: 320 }, // (1)
  { kind: "transcript.partial", text: "Book a", final: true, source: "deepgram" }, // (2)
  { kind: "transcript.final", text: " Book a table. ", source: "deepgram" }, // (3)
  { kind: "custom", timestampMs: 40, metadata: { event: "dtmf", digit: "1" } } // (4)
];

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" },
    turnHandling: { turnDetection: { mode: "manual" } }
  });
  for (const signal of SIGNALS) {
    const { signal: seen, evaluation } = await session.observeTurnSignal(signal); // (5)
    const actions = evaluation.actions.map((action) => action.kind).join(", ") || "nothing";
    console.log(`${seen.kind.padEnd(18)} t=${String(seen.timestampMs).padEnd(3)} ${actions}`);
  }
  return { pending: session.pendingInput, events: await session.events() };
}

if (process.argv[1] === import.meta.filename) await main();

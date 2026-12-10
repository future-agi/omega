// Live conversation: the semantic media plane. Frames carry meaning (transcript, intent, entities,
// prosody) and say which fidelity they were made at; speculation tracks an answer started early.
import {
  createLoopbackRealtimeTransportPair,
  createSemanticMediaPlane,
  selectFidelity,
  type SemanticNeed
} from "@omega/core";

export async function main() {
  const needs: Record<string, SemanticNeed> = {
    "intent only": { meaningOnly: true },
    "tone of voice": { needsProsody: true },
    "captions": { needsTranscript: true },
    "call recording": { needsAudio: true }
  };
  for (const [use, need] of Object.entries(needs)) {
    const full = selectFidelity(need, { maxCost: 10 }); // (1)
    const tight = selectFidelity(need, { maxCost: 2 });
    console.log(`${use}: ${full}; at most cost 2: ${tight}`);
  }

  const [transport] = createLoopbackRealtimeTransportPair();
  const plane = createSemanticMediaPlane({
    transport,
    sessionId: "desk",
    clock: () => 5_000,
    defaultBudget: { maxCost: 2 } // (2)
  });
  const frame = plane.produceFrame(
    "I want a refund for order 88",
    "continue",
    { needsProsody: true },
    {
      intent: "refund",
      entities: [{ label: "order", value: "88" }],
      prosody: { pitch: 0.7, rate: 0.6, energy: 0.9 }
    }
  );
  const tone = frame.prosody ? `energy ${frame.prosody.energy}` : "no prosody";
  console.log(`${frame.frameId}: ${frame.fidelity}, intent ${frame.intent}, ${tone}`);

  const early = plane.beginSpeculation({ // (3)
    partialInput: "I want a refund",
    predictedEndAt: 5_400,
    startAt: 5_100,
    idFactory: () => "a"
  });
  const kept = plane.resolveSpeculation(early, { actualEndAt: 5_450, predictionHeld: true });
  const { speculationId, status, effectiveLatencyMs } = kept;
  console.log(`${speculationId}: ${status}, effective latency ${effectiveLatencyMs} ms`);
  const guess = plane.beginSpeculation({
    partialInput: "Cancel",
    predictedEndAt: 6_000,
    idFactory: () => "b"
  });
  const dropped = plane.resolveSpeculation(guess, { // (4)
    actualEndAt: 6_300,
    predictionHeld: false
  });
  console.log(`${dropped.speculationId}: ${dropped.status}`);
  plane.close();
  return { frame, kept, dropped, plane };
}

if (process.argv[1] === import.meta.filename) await main();

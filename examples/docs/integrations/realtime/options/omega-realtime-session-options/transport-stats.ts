// OmegaRealtimeSessionOptions: transportStats and transportStatsWindowSize.
import { OmegaRealtimeSession } from "@omega/core";

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" },
    transportStats: [{ latencyMs: 80, jitterMs: 4 }], // (1)
    transportStatsWindowSize: 2 // (2)
  });
  const samples = [{ latencyMs: 95 }, { latencyMs: 120, packetLoss: 0.01 }];
  await session.recordTransportStats(samples); // (3)
  return {
    window: session.transportStats.map((sample) => sample.latencyMs),
    total: session.transportStatsTotalSamples
  };
}

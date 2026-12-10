// RealtimeTransportStatsRecordOptions: where a batch of transport stats came from, and metadata
// for its realtime.transport.stats event.
import { OmegaRealtimeSession } from "@omega/core";

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
  });
  const polled = await session.recordTransportStats({ latencyMs: 90, jitterMs: 3 }); // (1)
  const reported = await session.recordTransportStats(
    [
      { participantIdentity: "caller", latencyMs: 140, packetLoss: 0.02 },
      { participantIdentity: "agent", latencyMs: 60 }
    ],
    { source: "client-report", metadata: { region: "eu-west" } } // (2)
  );
  return { polled: polled.data, reported: reported.data, window: session.transportStats }; // (3)
}

if (process.argv[1] === import.meta.filename) await main();

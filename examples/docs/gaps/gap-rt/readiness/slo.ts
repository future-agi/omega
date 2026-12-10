// Realtime readiness: SLO metrics from a transport session log you record, and a verdict that names
// every objective the session missed.
import {
  computeTransportMetrics,
  evaluateTransportSlo,
  percentiles,
  projectStatsToEvents,
  type TransportSessionEvent
} from "@omega/core";

export async function main() {
  const rtts = [48, 52, 47, 55, 61, 49, 50, 58, 320, 51];
  const log: TransportSessionEvent[] = [ // (1)
    { type: "connection_attempt", kind: "websocket", timestampMs: 0 },
    { type: "handshake_completed", kind: "websocket", handshakeLatencyMs: 140, timestampMs: 1 },
    { type: "connection_attempt", kind: "websocket", timestampMs: 5_000 },
    { type: "connection_failed", kind: "websocket", reason: "tls timeout", timestampMs: 9_000 },
    { type: "reconnect", kind: "websocket", attempt: 1, timestampMs: 9_100 },
    ...rtts.map((roundTripMs, i) => ({ type: "rtt_sample" as const, roundTripMs, timestampMs: i })),
    ...rtts.map((_, i) => ({ type: "frame_sent" as const, sequence: i, timestampMs: i })),
    { type: "frame_dropped", reason: "overflow", timestampMs: 11 }
  ];
  const metrics = computeTransportMetrics(log); // (2)
  const { p50, p95, p99 } = metrics.roundTripMs;
  const { connectionSuccessRate, reconnectCount, jitterMs, framesSent, frameDropRate } = metrics;
  console.log(`connections: ${connectionSuccessRate} succeeded, ${reconnectCount} reconnect`);
  console.log(`round trip: p50 ${p50}, p95 ${p95}, p99 ${p99} ms`);
  console.log(`jitter: ${jitterMs?.toFixed(1)} ms`);
  console.log(`frames: ${framesSent} sent, drop rate ${frameDropRate?.toFixed(3)}`);
  const bundle = percentiles([10, 20, 30, 40]); // (3)
  console.log(`percentiles of [10, 20, 30, 40]: ${JSON.stringify(bundle)}`);

  const verdict = evaluateTransportSlo(metrics, { // (4)
    minConnectionSuccessRate: 0.99,
    maxRoundTripP95Ms: 250,
    maxJitterMs: 80,
    maxFrameDropRate: 0.05,
    maxReconnects: 3
  });
  console.log(`verdict: ${verdict.kind}`);
  for (const breach of verdict.breaches) {
    const observed = Number(breach.observed.toFixed(3));
    console.log(`  ${breach.slo}: ${observed} is ${breach.direction} ${breach.threshold}`);
  }
  const stats = {
    latencyMs: 90, jitterMs: 4,
    droppedFraction: 0, framesSent: 2, framesReceived: 1
  };
  const snapshot = projectStatsToEvents({ kind: "websocket", ...stats }, 12); // (5)
  console.log(`from a stats snapshot: ${snapshot.map((event) => event.type).join(", ")}`);
  return { metrics, verdict };
}

if (process.argv[1] === import.meta.filename) await main();

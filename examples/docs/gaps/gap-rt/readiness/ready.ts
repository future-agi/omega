// Realtime readiness, complex example: is this transport ready? Two ways to reach the voice server
// from a browser, a direct WebSocket and one through a relay, are each measured, held to the
// conformance kit and an SLO, checked for security, and put through the readiness gate twice.
import {
  WebSocketRealtimeTransport,
  computeTransportMetrics,
  createFaultInjectingWire,
  describeRealtimeTransport,
  evaluateTransportReadiness,
  evaluateTransportSlo,
  runTransportConformance,
  type OmegaTransportReadinessEvidenceBundle,
  type RealtimeDuplexChannel,
  type TransportSessionEvent,
  type WebSocketLike
} from "@omega/core";
import { runOmegaRealtimeAdapterConformance } from "@omega/realtime-adapter";

export interface Route {
  readonly name: string;
  readonly url: string; // (1)
  readonly productionUrl: string;
}

async function measure(url: string, clock: () => number, pings = 20) {
  const log: TransportSessionEvent[] = [];
  const startedAt = clock();
  log.push({ type: "connection_attempt", kind: "websocket", timestampMs: startedAt });
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
  const transport = new WebSocketRealtimeTransport(socket);
  await transport.negotiate({});
  const handshakeLatencyMs = clock() - startedAt;
  log.push({
    type: "handshake_completed",
    kind: "websocket",
    handshakeLatencyMs,
    timestampMs: clock()
  });

  const echoes = new Map<number, () => void>();
  transport.onReceive((frame) => echoes.get(frame.sequence ?? -1)?.());
  for (let sequence = 1; sequence <= pings; sequence += 1) {
    const sentAt = clock();
    const echoed = new Promise<void>((resolve) => echoes.set(sequence, resolve));
    transport.send({ data: new Uint8Array(160), mimeType: "audio/pcm", sequence }); // (2)
    log.push({ type: "frame_sent", sequence, timestampMs: sentAt });
    await echoed;
    log.push({ type: "rtt_sample", roundTripMs: clock() - sentAt, timestampMs: clock() });
  }
  transport.close();
  return log;
}

const asSocket = (channel: RealtimeDuplexChannel): WebSocketLike => ({
  send: (data) => {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    void channel.send(bytes);
  },
  addEventListener: (_type, listener) => channel.onMessage((data) => listener({ data })),
  close: () => channel.close?.()
});

async function conformanceEvidence() { // (1)
  const build = (channel: RealtimeDuplexChannel) =>
    new WebSocketRealtimeTransport(asSocket(channel));
  const report = await runTransportConformance(build(createFaultInjectingWire().localChannel), {
    makeWiredPair: () => {
      const wire = createFaultInjectingWire();
      const [local, remote] = [build(wire.localChannel), build(wire.remoteChannel)];
      return { local, remote, fault: wire.controls };
    },
    makeTransport: () => build(createFaultInjectingWire().localChannel)
  });
  // Declare what the scenarios measured, audio frames both ways over a WebSocket, and make the round
  // trip the probe for each: a declared capability with no probe is unverified, never passed.
  const roundTrip = report.scenarios.some((s) => s.scenario === "happy_round_trip" && s.outcome === "pass");
  const measured = () => ({ ok: roundTrip, summary: "audio frames made the round trip" });
  const websocket = describeRealtimeTransport("websocket");
  const declared = await runOmegaRealtimeAdapterConformance({
    descriptor: {
      ...websocket,
      capabilities: Object.fromEntries(Object.keys(websocket.capabilities).map((k) => [k, k === "audio" || k === "duplex"])) as Record<keyof typeof websocket.capabilities, boolean>
    },
    requiredProtocols: ["websocket"],
    requiredRuntimes: ["browser"],
    requiredCapabilities: ["audio", "duplex"],
    capabilityProbes: { audio: measured, duplex: measured },
    protocolProbes: { websocket: measured }
  });
  const failed = [
    ...report.scenarios.filter((s) => s.outcome === "fail").map((s) => s.scenario),
    ...declared.gates.filter((g) => g.status === "failed" || g.status === "unverified").map((g) => g.id)
  ];
  return {
    status: failed.length === 0 ? "passed" : "failed",
    reasons: failed.length === 0 ? [`${report.counts.passed} scenarios passed`] : failed
  } as const;
}

export async function main(routes: readonly Route[], clock = () => performance.now()) {
  const conformance = await conformanceEvidence();
  const evidence = new Map<string, OmegaTransportReadinessEvidenceBundle>();
  for (const route of routes) {
    const metrics = computeTransportMetrics(await measure(route.url, clock));
    const slo = evaluateTransportSlo(metrics, { // (1)
      maxRoundTripP95Ms: 250,
      maxHandshakeP95Ms: 500
    });
    const { p50, p95 } = metrics.roundTripMs;
    console.log(`${route.name}: round trip p50 ${p50} ms, p95 ${p95} ms; SLO ${slo.kind}`);
    evidence.set(route.name, {
      conformance,
      slo: {
        status: slo.kind === "meets" ? "passed" : "failed",
        reasons: slo.breaches.map((b) => `${b.label} ${b.observed} above ${b.threshold}`)
      },
      security: route.productionUrl.startsWith("wss://") // (2)
        ? { status: "passed", reasons: ["TLS (wss)"] }
        : { status: "failed", reasons: [`${route.productionUrl} is not encrypted`] }
    });
  }
  const policies = {
    "default policy": {}, // (3)
    "interop not required yet": { interop: { required: false } } // (4)
  };
  for (const [label, policy] of Object.entries(policies)) {
    console.log(`${label}:`);
    for (const [name, bundle] of evidence) {
      const verdict = evaluateTransportReadiness(bundle, { policy, transportRef: name });
      console.log(`  ${name}: ${verdict.ready ? "ready" : "not ready"}`);
      for (const blocker of verdict.blockers) console.log(`    ${blocker}`);
    }
  }
  return evidence;
}

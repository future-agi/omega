import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeTransportMetrics,
  evaluateTransportReadiness,
  evaluateTransportSlo,
  isOmegaTransportReadinessVerdict,
  parseOmegaTransportReadinessVerdict,
  percentiles,
  runTransportConformance,
  createLoopbackRealtimeTransportPair
} from "@omega/core";
import { main as adapterConformance } from "./adapter-conformance.ts";
import { main as conformance } from "./conformance.ts";
import { main as gate } from "./gate.ts";
import { main as readyOutput } from "./ready-output.ts";
import { main as ready } from "./ready.ts";
import { main as slo } from "./slo.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => c.arguments[0]);
const INTEROP = "interop: no interoperability evidence supplied (real-infra interop run required: e.g. Asterisk/FreeSWITCH for SIP, browser+SFU for WebRTC)";

test("conformance: the WebSocket transport passes all ten; one that drops sequence numbers fails four", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const [websocket, forgetful] = await conformance();
  assert.deepEqual(lines(log), [
    "websocket: passed (10 pass, 0 fail, 0 skipped)",
    "forgetful: failed (6 pass, 4 fail, 0 skipped)",
    "  ordered_delivery: frames arrived in send order",
    "  dropped_frame: loss did not corrupt later frames (3 and 4 still arrive intact)",
    "  reordered_frames: sequence numbers are PRESERVED (without them, a reorder is undetectable)",
    "  duplicate_frame: the duplicate is dedupable via the preserved sequence number (idempotency)"
  ]);
  assert.equal(websocket!.transportKind, "websocket");
  assert.equal(forgetful!.passed, false);
});

test("conformance: with no factories every scenario is skipped and the report still passes", async () => {
  const [transport] = createLoopbackRealtimeTransportPair();
  const report = await runTransportConformance(transport);
  assert.equal(report.passed, true);
  assert.equal(report.counts.skipped, 10);
});

test("conformance: a wire that delivers on a timer fails the delivery scenarios", async () => {
  const timerWire = () => {
    const [a, b] = [[] as Array<(d: Uint8Array) => void>, [] as Array<(d: Uint8Array) => void>];
    const channel = (inbound: typeof a, outbound: typeof a) => ({
      send: (data: Uint8Array) => { setTimeout(() => outbound.forEach((l) => l(data.slice())), 0); },
      onMessage: (l: (d: Uint8Array) => void) => void inbound.push(l)
    });
    return [channel(a, b), channel(b, a)] as const;
  };
  const { LoopbackRealtimeTransport, createFaultInjectingWire } = await import("@omega/core");
  const report = await runTransportConformance(new LoopbackRealtimeTransport(timerWire()[0]), {
    scenarios: ["happy_round_trip"],
    makeWiredPair: () => {
      const [local, remote] = timerWire();
      return { local: new LoopbackRealtimeTransport(local), remote: new LoopbackRealtimeTransport(remote), fault: createFaultInjectingWire().controls };
    }
  });
  assert.equal(report.passed, false);
  assert.match(report.scenarios[0]!.evidence[0]!.detail, /received 0 frame/);
});

test("slo: metrics from a recorded log, nearest-rank percentiles, and the breaches named", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { verdict } = await slo();
  assert.deepEqual(lines(log), [
    "connections: 0.5 succeeded, 1 reconnect",
    "round trip: p50 51, p95 320, p99 320 ms",
    "jitter: 63.9 ms",
    "frames: 10 sent, drop rate 0.091",
    'percentiles of [10, 20, 30, 40]: {"count":4,"p50":20,"p95":40,"p99":40}',
    "verdict: breached",
    "  connectionSuccessRate: 0.5 is below 0.99",
    "  roundTripP95Ms: 320 is above 250",
    "  frameDropRate: 0.091 is above 0.05",
    "from a stats snapshot: rtt_sample, frame_sent, frame_sent"
  ]);
  assert.equal(verdict.breaches.some((b) => b.slo === "jitterMs"), false, "jitter 63.9 is under its 80 ms ceiling");
  const empty = computeTransportMetrics([]);
  assert.deepEqual(empty.roundTripMs, { count: 0, p50: null, p95: null, p99: null });
  assert.equal(evaluateTransportSlo(empty, { maxRoundTripP95Ms: 1, minConnectionSuccessRate: 1 }).kind, "meets", "no evidence never breaches");
  const soft = evaluateTransportSlo(computeTransportMetrics([{ type: "reconnect", kind: "websocket", attempt: 1, timestampMs: 0 }]), { maxReconnects: 0 });
  assert.equal(soft.kind, "degraded", "reconnects, jitter, handshake and backpressure are soft objectives");
  assert.deepEqual(percentiles([5]), { count: 1, p50: 5, p95: 5, p99: 5 });
});

test("gate: an empty bundle blocks on every required dimension; the verdict JSON parses back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { nothing, verdict } = await gate();
  const printed = lines(log) as string[];
  assert.deepEqual(printed.slice(0, 6), [
    "voice-ws is NOT production-ready: 4 blockers (required: conformance, slo, security, interop).",
    "  conformance: no conformance evidence supplied (wire-contract conformance is required)",
    "  slo: no SLO verdict supplied (latency/availability budget must be proven)",
    "  security: no security posture supplied (TLS/transport encryption + auth binding required)",
    `  ${INTEROP}`,
    '{"protocol":"omega-transport-readiness-gate/v0","gateId":"transport-readiness-c3098702dd254683","ready":false,"blockers":1,"requiredDimensions":["conformance","slo","security"],"failedDimensions":["slo"]}'
  ]);
  assert.equal(nothing.ready, false);
  assert.equal(parseOmegaTransportReadinessVerdict(JSON.parse(JSON.stringify(verdict))).fingerprint, verdict.fingerprint);
  assert.equal(isOmegaTransportReadinessVerdict({}), false);
  const again = evaluateTransportReadiness(
    { conformance: { status: "passed" }, slo: { status: "passed" }, security: { status: "passed" }, interop: { status: "passed" } },
    { transportRef: "x", at: "2026-09-27T12:00:00.000Z" }
  );
  assert.equal(again.ready, true);
  const unknown = evaluateTransportReadiness({ conformance: { present: true } }, { policy: { slo: { required: false }, security: { required: false }, interop: { required: false } } });
  assert.deepEqual(unknown.blockers, ['conformance: failed: conformance evidence reported status "unknown"']);
  const soakRequired = evaluateTransportReadiness({}, { policy: { soak: { required: true } } });
  assert.equal(soakRequired.requiredDimensions.includes("soak"), true);
});

const UNPROBED = "  unverified, no probe: audio, text, data, duplex, browserClient, serverWorkers, recording, ingress, egress, interruptionSignals, websocket";

test("adapter conformance: explicit requirements leave skipped binding gates; the defaults pass a WebSocket's coverage by its capabilities; nothing declared is verified without a probe", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await adapterConformance();
  assert.deepEqual(lines(log), [
    "browser voice: unverified",
    "  binding_present skipped: Realtime binding evidence was not provided.",
    "  transport_stats skipped: Realtime transport stats evidence was not available.",
    "  interrupt_propagation skipped: Realtime interrupt sink evidence was not available.",
    UNPROBED,
    "defaults: unverified",
    "  binding_present skipped: Realtime binding evidence was not provided.",
    "  transport_stats skipped: Realtime transport stats evidence was not available.",
    "  interrupt_propagation skipped: Realtime interrupt sink evidence was not available.",
    UNPROBED
  ]);
});

test("ready: the relay fails on p95; without interop evidence neither route is ready", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const evidence = await readyOutput();
  assert.deepEqual(lines(log), [
    "direct: round trip p50 45 ms, p95 50 ms; SLO meets",
    "relay: round trip p50 60 ms, p95 400 ms; SLO breached",
    "default policy:",
    "  direct: not ready",
    `    ${INTEROP}`,
    "  relay: not ready",
    "    slo: failed: round-trip p95 (ms) 400 above 250",
    `    ${INTEROP}`,
    "interop not required yet:",
    "  direct: ready",
    "  relay: not ready",
    "    slo: failed: round-trip p95 (ms) 400 above 250"
  ]);
  assert.equal(evidence.get("direct")?.conformance?.status, "passed");
  assert.equal(typeof ready, "function");
});

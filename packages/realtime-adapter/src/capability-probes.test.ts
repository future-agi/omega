// F-L12-01: the conformance kit certified every capability and protocol a descriptor declares from the
// declaration alone. Each declared capability and protocol now needs a probe that runs; without one its
// gate is `unverified` and the run is not ready. Every case below is one property; the per-capability and
// per-protocol cases are the mutation test: the gate passes while the feature works and fails once the
// feature is removed.
import { describe, expect, it } from "vitest";
import {
  createRealtimeRoomDataChannelAdapter,
  OmegaRuntime,
  ProviderRegistry,
  type JsonObject,
  type ModelProvider,
  type ModelResponse,
  type RealtimeTransportCapabilities,
  type RealtimeTransportProtocol
} from "@omega/core";
import * as adapter from "./index.js";

type Capability = keyof RealtimeTransportCapabilities;

const CAPABILITIES: readonly Capability[] = [
  "audio", "video", "text", "data", "duplex", "browserClient", "serverWorkers",
  "telephony", "recording", "ingress", "egress", "handoff", "interruptionSignals"
];
const PROTOCOLS: readonly RealtimeTransportProtocol[] = ["webrtc", "sip", "pstn", "rtp", "data-channel", "websocket", "http", "custom"];

class SilentProvider implements ModelProvider {
  readonly id = "silent";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    return { content: "never asked" };
  }
}

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

/** A provider's features: a probe exercises one, and "removing" it is the mutant. */
class FakeFeatures {
  private readonly removed = new Set<string>();
  remove(name: string): void { this.removed.add(name); }
  exercise(name: string): { ok: boolean; summary: string; evidence: JsonObject } {
    const ok = !this.removed.has(name);
    return { ok, summary: ok ? `${name} answered` : `${name} did not answer`, evidence: { feature: name } };
  }
}

function only(name?: Capability): RealtimeTransportCapabilities {
  return Object.fromEntries(CAPABILITIES.map((item) => [item, item === name])) as unknown as RealtimeTransportCapabilities;
}

function binding(config: adapter.OmegaRealtimeAdapterConfig) {
  return adapter.createOmegaRealtimeAdapterBinding(config, {
    adapter: createRealtimeRoomDataChannelAdapter({
      allowAnyParticipant: true,
      room: new FakeRoom(),
      agent: { id: "a", name: "a", instructions: "x", model: "silent" },
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new SilentProvider()) }),
      sessionId: "capability-probes"
    }),
    statsPollers: [{ id: "stats", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 1 }) }],
    interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
  });
}

async function kit(config: adapter.OmegaRealtimeAdapterConfig, extra: Partial<adapter.OmegaRealtimeProviderConformanceKitOptions> = {}) {
  const provider = adapter.createOmegaRealtimeProviderAdapter(config);
  return adapter.runOmegaRealtimeProviderConformanceKit({
    provider,
    binding: binding(config),
    requiredProtocols: config.protocols ?? [],
    requiredRuntimes: config.runtimes ?? [],
    requiredCapabilities: CAPABILITIES.filter((name) => config.capabilities?.[name] === true),
    requiredStatsPollers: 1,
    requiredInterruptSinks: 1,
    ...extra
  });
}

const gate = (result: { report: adapter.OmegaRealtimeAdapterConformanceReport }, id: string) =>
  result.report.gates.find((item) => item.id === id);

describe("F-L12-01: a declared capability needs a probe", () => {
  // Each capability alone, with one probed protocol, so only that capability's gate decides.
  const websocketProbe = { websocket: () => ({ ok: true }) };

  for (const name of CAPABILITIES.filter((item) => item !== "interruptionSignals")) {
    it(`${name}: passes with a working probe, fails when the feature is removed, and is unverified with no probe`, async () => {
      const config = { id: `only-${name}`, protocols: ["websocket" as const], runtimes: ["server" as const], capabilities: only(name) };
      const features = new FakeFeatures();
      const probes = { [name]: () => features.exercise(name) };

      const working = await kit(config, { capabilityProbes: probes, protocolProbes: websocketProbe });
      expect(gate(working, `capability_probe:${name}`)).toMatchObject({
        status: "passed", metadata: { target: "capability", name, source: "probe", evidence: { feature: name } }
      });
      expect([working.status, working.ready]).toEqual(["passed", true]);

      features.remove(name);
      const removed = await kit(config, { capabilityProbes: probes, protocolProbes: websocketProbe });
      expect(gate(removed, `capability_probe:${name}`)?.status).toBe("failed");
      expect(gate(removed, `capability_probe:${name}`)?.summary).toContain(`${name} did not answer`);
      expect([removed.status, removed.ready]).toEqual(["failed", false]);

      const unprobed = await kit(config, { protocolProbes: websocketProbe });
      expect(gate(unprobed, `capability_probe:${name}`)).toMatchObject({ status: "unverified", metadata: { source: "none" } });
      expect(gate(unprobed, `capability_probe:${name}`)?.summary).toContain(`Pass capabilityProbes.${name}, or declare ${name}: false.`);
      expect([unprobed.status, unprobed.ready]).toEqual(["unverified", false]);
    });
  }

  it("interruptionSignals: the run's own interrupt is its evidence; with no interrupt it is unverified, and a failed one fails it", async () => {
    const config = { id: "only-interrupts", protocols: ["websocket" as const], runtimes: ["server" as const], capabilities: only("interruptionSignals") };
    const sent = await kit(config, { protocolProbes: websocketProbe });
    expect(gate(sent, "capability_probe:interruptionSignals")).toMatchObject({ status: "passed", metadata: { source: "interrupt_propagation" } });
    expect(sent.ready).toBe(true);

    const notSent = await kit(config, { protocolProbes: websocketProbe, interrupt: false });
    expect(gate(notSent, "capability_probe:interruptionSignals")?.status).toBe("unverified");
    expect(notSent.ready).toBe(false);

    const missed = await kit(config, { protocolProbes: websocketProbe, interrupt: { expectedSinkIds: ["no-such-sink"] } });
    expect(gate(missed, "capability_probe:interruptionSignals")?.status).toBe("failed");
  });

  it("a capability declared false gets no probe gate and its probe is not run", async () => {
    let calls = 0;
    const config = { id: "no-video", protocols: ["websocket" as const], runtimes: ["server" as const], capabilities: only("audio") };
    const result = await kit(config, {
      capabilityProbes: { audio: () => ({ ok: true }), video: () => { calls += 1; return { ok: true }; } },
      protocolProbes: websocketProbe
    });
    expect(gate(result, "capability_probe:video")).toBeUndefined();
    expect(calls).toBe(0);
    expect(result.ready).toBe(true);
  });
});

describe("F-L12-01: a declared protocol needs a probe", () => {
  for (const name of PROTOCOLS) {
    it(`${name}: passes with a working probe, fails when the protocol is removed, and is unverified with no probe`, async () => {
      const config = { id: `proto-${name}`, protocols: [name], runtimes: ["server" as const], capabilities: only() };
      const features = new FakeFeatures();
      const probes = { [name]: () => features.exercise(name) };

      const working = await kit(config, { protocolProbes: probes });
      expect(gate(working, `protocol_probe:${name}`)).toMatchObject({ status: "passed", metadata: { target: "protocol", name } });
      expect(working.ready).toBe(true);

      features.remove(name);
      const removed = await kit(config, { protocolProbes: probes });
      expect(gate(removed, `protocol_probe:${name}`)?.status).toBe("failed");
      expect(removed.ready).toBe(false);

      const unprobed = await kit(config);
      expect(gate(unprobed, `protocol_probe:${name}`)?.status).toBe("unverified");
      expect(gate(unprobed, `protocol_probe:${name}`)?.summary).toContain(`Pass protocolProbes["${name}"]`);
      expect(unprobed.ready).toBe(false);
    });
  }
});

describe("F-L12-01: how a probe can fail", () => {
  const config = { id: "probe-failures", protocols: ["websocket" as const], runtimes: ["server" as const], capabilities: only("audio") };
  const websocketProbe = { websocket: () => ({ ok: true }) };

  it("a probe that throws fails its gate with the message", async () => {
    const result = await kit(config, { capabilityProbes: { audio: () => { throw new Error("no media server"); } }, protocolProbes: websocketProbe });
    expect(gate(result, "capability_probe:audio")?.summary).toContain("the probe threw: no media server");
    expect(result.status).toBe("failed");
  });

  it("a probe that runs past probeTimeoutMs fails its gate and its signal is aborted", async () => {
    let aborted = false;
    const result = await kit(config, {
      probeTimeoutMs: 50,
      capabilityProbes: {
        audio: ({ signal }) => new Promise(() => { signal.addEventListener("abort", () => { aborted = true; }); })
      },
      protocolProbes: websocketProbe
    });
    expect(gate(result, "capability_probe:audio")?.summary).toContain("did not finish within 50 ms");
    expect(aborted).toBe(true);
    expect(result.ready).toBe(false);
  });

  it("a probe that returns no { ok } result fails its gate", async () => {
    const result = await kit(config, {
      capabilityProbes: { audio: (() => "yes") as unknown as adapter.OmegaRealtimeConformanceProbe },
      protocolProbes: websocketProbe
    });
    expect(gate(result, "capability_probe:audio")?.summary).toContain("returned no { ok } result");
  });

  it("only ok: true passes: a truthy non-boolean is refused", async () => {
    const result = await kit(config, {
      capabilityProbes: { audio: (() => ({ ok: 1 })) as unknown as adapter.OmegaRealtimeConformanceProbe },
      protocolProbes: websocketProbe
    });
    expect(gate(result, "capability_probe:audio")?.status).toBe("failed");
  });

  it("a probe receives the target, the descriptor and the binding", async () => {
    const seen: unknown[] = [];
    await kit(config, {
      capabilityProbes: { audio: (context) => { seen.push(context.target, context.descriptor.id, context.binding !== undefined); return { ok: true }; } },
      protocolProbes: websocketProbe
    });
    expect(seen).toEqual([{ kind: "capability", name: "audio" }, "probe-failures", true]);
  });
});

describe("F-L12-01: a broken binding is a failed gate, not a crashed run", () => {
  it("a stats poller that throws fails transport_stats", async () => {
    const config = { id: "bad-stats", protocols: ["websocket" as const], runtimes: ["server" as const], capabilities: only() };
    const bound = adapter.createOmegaRealtimeAdapterBinding(config, {
      adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent: { id: "a", name: "a", instructions: "x", model: "silent" } }),
      statsPollers: [{ id: "stats", sample: () => { throw new Error("stats endpoint down"); } }]
    });
    const report = await adapter.runOmegaRealtimeAdapterConformance({ descriptor: adapter.createOmegaRealtimeAdapterDescriptor(config), binding: bound, interrupt: false });
    expect(report.gates.find((item) => item.id === "transport_stats")).toMatchObject({ status: "failed", summary: "Realtime transport stats polling threw: stats endpoint down." });
    expect(report.status).toBe("failed");
  });

  it("an interrupt that throws fails interrupt_propagation and the interruptionSignals evidence", async () => {
    const config = { id: "bad-interrupt", protocols: ["websocket" as const], runtimes: ["server" as const], capabilities: only("interruptionSignals") };
    const room = { localParticipant: { publishData: async () => { throw new Error("room closed"); } }, on() { return room; }, off() { return room; } };
    const bound = adapter.createOmegaRealtimeAdapterBinding(config, {
      adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room, agent: { id: "a", name: "a", instructions: "x", model: "silent" } }),
      interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
    });
    const report = await adapter.runOmegaRealtimeAdapterConformance({ descriptor: adapter.createOmegaRealtimeAdapterDescriptor(config), binding: bound, stats: false });
    expect(report.gates.find((item) => item.id === "interrupt_propagation")).toMatchObject({ status: "failed", summary: "Realtime interrupt threw: room closed." });
    expect(report.gates.find((item) => item.id === "capability_probe:interruptionSignals")?.status).toBe("failed");
  });
});

describe("F-L12-01: unverified evidence never reads as ready downstream", () => {
  it("release evidence of an unverified run is not passed and names the unverified gates", async () => {
    const result = await kit({ id: "claims", protocols: ["sip"], runtimes: ["server"], capabilities: only("recording") });
    expect(result.releaseEvidence).toMatchObject({ status: "unverified", passed: false, score: 0 });
    expect(result.releaseEvidence.metadata).toMatchObject({
      unverifiedGates: 2,
      unverifiedGateIds: ["capability_probe:recording", "protocol_probe:sip"],
      unverifiedCapabilities: ["recording"],
      unverifiedProtocols: ["sip"],
      verifiedCapabilities: [],
      verifiedProtocols: []
    });
    expect(result.summary).toMatchObject({ ready: false, unverifiedGates: 2 });
  });

  it("the proof receipt of an unverified run is failed, and each unverified check says so", async () => {
    const result = await kit({ id: "claims", protocols: ["sip"], runtimes: ["server"], capabilities: only("recording") });
    expect(result.proofReceipt.status).toBe("failed");
    const check = result.proofReceipt.checks.find((item) => item.id === "capability_probe:recording");
    expect(check).toMatchObject({ status: "failed", metadata: { verification: "unverified" } });
    expect(check?.assertions[0]).toContain("has no probe");
  });

  it("the proof receipt of a warning run is a warning, not passed", async () => {
    // Every declared item is probed and the descriptor's own capability-implied transports are met (browserClient
    // means a browser runtime and webrtc); stats polling is skipped by option.
    const capabilities = { ...only(), audio: true, text: true, data: true, duplex: true, interruptionSignals: true, browserClient: true };
    const config = { id: "web-only", protocols: ["webrtc" as const], runtimes: ["browser" as const], capabilities };
    const ok = () => ({ ok: true });
    const report = await adapter.runOmegaRealtimeAdapterConformance({
      descriptor: adapter.createOmegaRealtimeAdapterDescriptor(config),
      binding: binding(config),
      capabilityProbes: { audio: ok, text: ok, data: ok, duplex: ok, browserClient: ok },
      protocolProbes: { webrtc: ok },
      stats: false
    });
    expect(report.status).toBe("warning");
    expect(adapter.omegaRealtimeAdapterConformanceReportToProofReceipt(report).status).toBe("warning");
  });

  it("probe evidence that carries a credential value is redacted and fails no_secret_values", async () => {
    const report = await adapter.runOmegaRealtimeAdapterConformance({
      descriptor: adapter.createOmegaRealtimeAdapterDescriptor({ id: "leaky", protocols: ["websocket"], runtimes: ["server"], capabilities: only("audio") }),
      capabilityProbes: { audio: () => ({ ok: true, evidence: { token: "probe-secret-value-123" } }) },
      protocolProbes: { websocket: () => ({ ok: true }) },
      forbiddenSubstrings: ["probe-secret-value-123"],
      stats: false,
      interrupt: false
    });
    expect(report.gates.find((item) => item.id === "no_secret_values")?.status).toBe("failed");
    expect(JSON.stringify(report)).not.toContain("probe-secret-value-123");
  });
});

describe("createOmegaRealtimeMediaFrameProbe", () => {
  const context = (signal = new AbortController().signal) => ({
    target: { kind: "capability" as const, name: "audio" as const },
    descriptor: adapter.createOmegaRealtimeAdapterDescriptor({ id: "media" }),
    signal
  });

  it("passes on one frame of the kind with data", async () => {
    const probe = adapter.createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: () => [{ kind: "audio", data: new Uint8Array(160), mimeType: "audio/pcmu" }] });
    expect(await probe(context())).toMatchObject({ ok: true, evidence: { kind: "audio", bytes: 160, mimeType: "audio/pcmu" } });
  });

  it("fails on a stream that ends before its first frame", async () => {
    const probe = adapter.createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: async function* () {} });
    expect(await probe(context())).toMatchObject({ ok: false, summary: "the audio frame source ended before its first frame" });
  });

  it("fails on a frame of another kind", async () => {
    const probe = adapter.createOmegaRealtimeMediaFrameProbe({ kind: "video", frames: () => [{ kind: "audio", data: new Uint8Array(4) }] });
    expect((await probe(context())).ok).toBe(false);
  });

  it("fails on an empty payload", async () => {
    const probe = adapter.createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: () => [{ kind: "audio", data: new Uint8Array(0) }] });
    expect((await probe(context())).ok).toBe(false);
  });

  it("closes the stream after the first frame", async () => {
    let closed = false;
    const probe = adapter.createOmegaRealtimeMediaFrameProbe({
      kind: "audio",
      frames: async function* () {
        try { yield { kind: "audio", data: new Uint8Array(2) }; yield { kind: "audio", data: new Uint8Array(2) }; } finally { closed = true; }
      }
    });
    expect((await probe(context())).ok).toBe(true);
    expect(closed).toBe(true);
  });
});

describe("createOmegaRealtimeDataChannelProbe", () => {
  const descriptor = adapter.createOmegaRealtimeAdapterDescriptor({ id: "data" });
  const target = { kind: "protocol" as const, name: "data-channel" as const };
  function roomBinding(room: { localParticipant: { publishData: (data: Uint8Array) => Promise<void> }; on(): unknown; off(): unknown }, allowed?: readonly string[]) {
    return adapter.createOmegaRealtimeAdapterBinding({ id: "data" }, {
      adapter: createRealtimeRoomDataChannelAdapter({
        room,
        agent: { id: "a", name: "a", instructions: "x", model: "silent" },
        runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new SilentProvider()) }),
        ...(allowed !== undefined ? { allowedParticipantIdentities: allowed } : { allowAnyParticipant: true }) // port 4b: port 4a requires a participant policy
      })
    });
  }

  it("passes when a command is acked through the room's publishData", async () => {
    const published: Uint8Array[] = [];
    const room = { localParticipant: { publishData: async (data: Uint8Array) => { published.push(data); } }, on() { return room; }, off() { return room; } };
    const result = await adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })({ target, descriptor, binding: roomBinding(room), signal: new AbortController().signal });
    expect(result.ok).toBe(true);
    expect(published.length).toBeGreaterThan(0);
  });

  it("fails when the room cannot publish (the data channel is gone)", async () => {
    const room = { localParticipant: { publishData: async () => { throw new Error("data channel closed"); } }, on() { return room; }, off() { return room; } };
    const probe = adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" });
    await expect(probe({ target, descriptor, binding: roomBinding(room), signal: new AbortController().signal })).rejects.toThrow("data channel closed");
  });

  it("fails when the adapter does not admit the probe's identity", async () => {
    const room = { localParticipant: { publishData: async () => {} }, on() { return room; }, off() { return room; } };
    const result = await adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "visitor" })({ target, descriptor, binding: roomBinding(room, ["caller"]), signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: false });
    expect(result.summary).toContain("dropped the command");
    const admitted = await adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })({ target, descriptor, binding: roomBinding(room, ["caller"]), signal: new AbortController().signal });
    expect(admitted.ok).toBe(true);
  });

  it("fails without a binding", async () => {
    const result = await adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })({ target, descriptor, signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: false, summary: "the data-channel probe needs the binding under test" });
  });

  it("refuses to be created without the identity the probe speaks as, which no closed room admits by default", () => {
    const named = "createOmegaRealtimeDataChannelProbe: participantIdentity is required";
    // A JavaScript caller (or a cast) can still leave it out; the probe never falls back to an identity of its own.
    const create = adapter.createOmegaRealtimeDataChannelProbe as (options?: unknown) => unknown;
    expect(() => create()).toThrow(TypeError);
    expect(() => create()).toThrow(named);
    expect(() => create({})).toThrow(named);
    expect(() => create({ participantIdentity: "" })).toThrow(named);
    expect(() => create({ participantIdentity: "   " })).toThrow(named);
    expect(() => create({ participantIdentity: 42 })).toThrow(named);
    expect(() => create({ topic: "omega" })).toThrow(named);
  });

  it("speaks as the identity it is given, which a closed room admits", async () => {
    const room = { localParticipant: { publishData: async () => {} }, on() { return room; }, off() { return room; } };
    const closed = roomBinding(room, ["owner"]);
    expect((await adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "owner" })({ target, descriptor, binding: closed, signal: new AbortController().signal })).ok).toBe(true);
    expect((await adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "omega-conformance-probe" })({ target, descriptor, binding: closed, signal: new AbortController().signal })).ok).toBe(false);
  });
});

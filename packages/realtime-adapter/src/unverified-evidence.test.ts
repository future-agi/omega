// R1-realtime-kits-b: the second round on F-L12-01. An unverified run scores 0 in its release evidence,
// like a failed one, but keeps the label `unverified`; a required media source that is missing says how
// to supply one, also when there is no binding at all; the data-channel probe does not pass on an ack
// that never left the room; and the interruptionSignals and frame-kind rules the docs state hold. One
// case per property.
import { describe, expect, it } from "vitest";
import {
  createRealtimeRoomDataChannelAdapter,
  OmegaRuntime,
  ProviderRegistry,
  type ModelProvider,
  type ModelResponse,
  type RealtimeTransportCapabilities
} from "@omega/core";
import * as adapter from "./index.js";

class SilentProvider implements ModelProvider {
  readonly id = "silent";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    return { content: "never asked" };
  }
}

type PublishData = (data: Uint8Array) => Promise<void>;
function room(publishData: PublishData = async () => {}) {
  const value = { localParticipant: { publishData }, on() { return value; }, off() { return value; } };
  return value;
}

const NONE: RealtimeTransportCapabilities = {
  audio: false, video: false, text: false, data: false, duplex: false, browserClient: false, serverWorkers: false,
  telephony: false, recording: false, ingress: false, egress: false, handoff: false, interruptionSignals: false
};

function binding(
  config: adapter.OmegaRealtimeAdapterConfig,
  options: { readonly publishData?: PublishData; readonly interruptSink?: boolean } = {}
) {
  return adapter.createOmegaRealtimeAdapterBinding(config, {
    adapter: createRealtimeRoomDataChannelAdapter({
      allowAnyParticipant: true,
      room: room(options.publishData),
      agent: { id: "a", name: "a", instructions: "x", model: "silent" },
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new SilentProvider()) }),
      sessionId: "unverified-evidence"
    }),
    autoStartMedia: false,
    statsPollers: [{ id: "stats", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 1 }) }],
    ...(options.interruptSink === false ? {} : { interruptControllers: [{ id: "barge-in", interrupt: () => {} }] })
  });
}

async function kit(capabilities: Partial<RealtimeTransportCapabilities>, extra: Partial<adapter.OmegaRealtimeProviderConformanceKitOptions> = {}) {
  const config: adapter.OmegaRealtimeAdapterConfig = { id: "score-desk", runtimes: ["server"], protocols: ["websocket"], capabilities: { ...NONE, ...capabilities } };
  return adapter.runOmegaRealtimeProviderConformanceKit({
    provider: adapter.createOmegaRealtimeProviderAdapter(config),
    binding: binding(config),
    requiredProtocols: ["websocket"],
    requiredRuntimes: ["server"],
    requiredCapabilities: [],
    ...extra
  });
}

const gate = (report: adapter.OmegaRealtimeAdapterConformanceReport, id: string) => report.gates.find((item) => item.id === id);

describe("release evidence score: unverified scores 0 and keeps its label", () => {
  it("an unverified run's evidence has score 0, passed false and status unverified, never failed", async () => {
    const result = await kit({ recording: true }, { protocolProbes: { websocket: () => ({ ok: true }) } });
    expect(result.status).toBe("unverified");
    expect(result.releaseEvidence).toMatchObject({ status: "unverified", passed: false, score: 0 });
    expect(result.releaseEvidence.status).not.toBe("failed");
    expect(result.summary).toMatchObject({ status: "unverified", ready: false });
  });

  it("the other statuses keep their scores: passed 1, warning 0.75, failed 0 (control)", async () => {
    const passed = await kit({}, { protocolProbes: { websocket: () => ({ ok: true }) } });
    expect(passed.releaseEvidence).toMatchObject({ status: "passed", passed: true, score: 1 });
    const warning = await kit({}, { protocolProbes: { websocket: () => ({ ok: true }) }, interrupt: false });
    expect(warning.releaseEvidence).toMatchObject({ status: "warning", passed: false, score: 0.75 });
    const failed = await kit({}, { protocolProbes: { websocket: () => ({ ok: false }) } });
    expect(failed.releaseEvidence).toMatchObject({ status: "failed", passed: false, score: 0 });
  });
});

describe("media_sources: a missing source says how to supply one", () => {
  const config: adapter.OmegaRealtimeAdapterConfig = { id: "media-desk", runtimes: ["server"], protocols: [] };
  const descriptor = adapter.createOmegaRealtimeAdapterDescriptor(config);

  it("a binding with no audio source fails with the way to add one", async () => {
    const report = await adapter.runOmegaRealtimeAdapterConformance({
      descriptor, binding: binding(config), stats: false, interrupt: false, requiredMediaSources: 1, requiredMediaKind: "audio"
    });
    expect(gate(report, "media_sources")).toMatchObject({
      status: "failed",
      summary: "Audio media source count 0 is below required count 1 (0 media source(s) of any kind). Bind a track or frame source of kind \"audio\" (the binding's tracks or frameSources, such as the caller's microphone track), or pass requiredMediaSources: 0 for a binding with no media."
    });
  });

  it("with no binding at all, a required media source fails media_sources instead of going unchecked", async () => {
    const report = await adapter.runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false, requiredMediaSources: 1, requiredMediaKind: "audio" });
    expect(gate(report, "media_sources")).toMatchObject({
      status: "failed",
      summary: "No binding was passed, so there is no audio media source (1 required). Bind a track or frame source of kind \"audio\" (the binding's tracks or frameSources, such as the caller's microphone track), or pass requiredMediaSources: 0 for a binding with no media.",
      metadata: { observed: 0, required: 1, kind: "audio", binding: false }
    });
    expect(report.status).toBe("failed");
  });

  it("with no binding and no media requirement there is no media_sources gate (control)", async () => {
    const report = await adapter.runOmegaRealtimeAdapterConformance({ descriptor, stats: false, interrupt: false });
    expect(gate(report, "media_sources")).toBeUndefined();
  });
});

describe("createOmegaRealtimeDataChannelProbe: the ack must leave the room", () => {
  const descriptor = adapter.createOmegaRealtimeAdapterDescriptor({ id: "data" });
  const target = { kind: "protocol" as const, name: "data-channel" as const };

  it("fails when publishing the ack threw, even though the error that followed it went out", async () => {
    const published: string[] = [];
    let refused = false;
    const publishData: PublishData = async (data) => {
      const kind = (JSON.parse(new TextDecoder().decode(data)) as { message: { kind: string } }).message.kind;
      if (kind === "realtime.command.ack" && !refused) {
        refused = true;
        throw new Error("publish refused: data channel congested");
      }
      published.push(kind);
    };
    const result = await adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })({
      target, descriptor, binding: binding({ id: "data" }, { publishData }), signal: new AbortController().signal
    });
    expect(refused).toBe(true);
    expect(published).not.toContain("realtime.command.ack");
    expect(published).toContain("realtime.command.error");
    expect(result.ok).toBe(false);
    expect(result.summary).toBe("the adapter answered the command with an error: publish refused: data channel congested");
    expect(result.evidence).toEqual({ replyKinds: ["realtime.event", "realtime.command.ack", "realtime.command.error"] });
  });

  it("passes when the room took the ack (control)", async () => {
    const result = await adapter.createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })({
      target, descriptor, binding: binding({ id: "data" }), signal: new AbortController().signal
    });
    expect(result).toMatchObject({ ok: true, evidence: { replyKinds: ["realtime.event", "realtime.command.ack"] } });
  });
});

describe("the rules the docs state", () => {
  it("interruptionSignals fails, not unverified, when requiredInterruptSinks is above 0 and the binding has no sink", async () => {
    const config: adapter.OmegaRealtimeAdapterConfig = { id: "no-sink", runtimes: ["server"], protocols: [], capabilities: { ...NONE, interruptionSignals: true } };
    const report = await adapter.runOmegaRealtimeAdapterConformance({
      descriptor: adapter.createOmegaRealtimeAdapterDescriptor(config),
      binding: binding(config, { interruptSink: false }),
      stats: false,
      requiredInterruptSinks: 1
    });
    expect(gate(report, "interrupt_propagation")?.status).toBe("failed");
    expect(gate(report, "capability_probe:interruptionSignals")).toMatchObject({ status: "failed", metadata: { source: "interrupt_propagation" } });
    const none = await adapter.runOmegaRealtimeAdapterConformance({
      descriptor: adapter.createOmegaRealtimeAdapterDescriptor(config),
      binding: binding(config, { interruptSink: false }),
      stats: false
    });
    expect(gate(none, "capability_probe:interruptionSignals")?.status).toBe("unverified");
  });

  it("the media-frame probe takes a frame that names no kind as its own kind, as the docs say", async () => {
    const context = { target: { kind: "capability" as const, name: "video" as const }, descriptor: adapter.createOmegaRealtimeAdapterDescriptor({ id: "frames" }), signal: new AbortController().signal };
    const raw = await adapter.createOmegaRealtimeMediaFrameProbe({ kind: "video", frames: () => [new Uint8Array(32)] })(context);
    expect(raw).toMatchObject({ ok: true, evidence: { bytes: 32 } });
    const other = await adapter.createOmegaRealtimeMediaFrameProbe({ kind: "video", frames: () => [{ kind: "audio", data: new Uint8Array(32) }] })(context);
    expect(other.ok).toBe(false);
  });
});

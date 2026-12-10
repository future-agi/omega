// F-L12-01 (P1, ruling 72): the telephony kit reported `passed` for SIP, PSTN, RTP, recording and handoff
// with no driver and no media source, by holding the provider's declaration to the same defaults. These
// are the audit's repro p1 and verify cases v01 (a)-(e) as tests, then the mutation test: with a probe per
// declared capability and protocol the kit passes, and removing any one of them fails it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentReleaseRealtimeProviderConformanceEvidenceFromProofReceipt,
  createAgentReleaseRecord,
  createRealtimeRoomDataChannelAdapter,
  OmegaRuntime,
  ProviderRegistry,
  type ModelProvider,
  type ModelResponse
} from "@omega/core";
// A namespace import, so each case fails on its own at the base commit, where the probe helpers are absent.
import * as realtime from "@omega/realtime-adapter";
import type {
  OmegaRealtimeAdapterConformanceReport,
  OmegaRealtimeCapabilityProbes,
  OmegaRealtimeConformanceProbe,
  OmegaRealtimeProtocolProbes
} from "@omega/realtime-adapter";
import { createOmegaRoomRealtimeProvider, runOmegaRoomRealtimeProviderConformance } from "@omega/realtime-room-provider";
import * as telephony from "./index.js";
import { startLoopbackSipUas, type LoopbackSipUas } from "../test/loopback-sip-uas.js";

class NoModel implements ModelProvider {
  readonly id = "no-model";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    throw new Error("the conformance kit never runs a turn");
  }
}

class FakeRoom {
  published = 0;
  constructor(private readonly canPublish = true) {}
  readonly localParticipant = {
    publishData: async () => {
      if (!this.canPublish) throw new Error("the room has no data channel");
      this.published += 1;
    }
  };
  on(): this { return this; }
  off(): this { return this; }
}

class FakeAudioTrack {
  readonly id = "caller-audio";
  readonly kind = "audio" as const;
  on(): this { return this; }
  off(): this { return this; }
}

class FakeVideoTrack {
  readonly id = "caller-video";
  readonly kind = "video" as const;
  on(): this { return this; }
  off(): this { return this; }
}

const gate = (report: OmegaRealtimeAdapterConformanceReport, id: string) => report.gates.find((item) => item.id === id);
const statusOf = (report: OmegaRealtimeAdapterConformanceReport, id: string) => gate(report, id)?.status;

function callBinding(
  provider: telephony.OmegaTelephonyRealtimeProvider,
  options: { readonly room?: FakeRoom; readonly audio?: boolean; readonly video?: boolean; readonly interrupt?: boolean } = {}
) {
  const adapter = createRealtimeRoomDataChannelAdapter({
    allowAnyParticipant: true,
    room: options.room ?? new FakeRoom(),
    agent: { id: "desk", name: "Desk", instructions: "x", model: "no-model" },
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new NoModel()) }),
    sessionId: "telephony-capability-evidence"
  });
  return provider.createCallBinding({
    adapter,
    call: { id: "call-1", direction: "inbound", from: "+15551112222", to: "+15550000000" },
    ...(options.audio === true ? { tracks: [{ id: "caller-audio", kind: "audio" as const, track: new FakeAudioTrack() }] } : {}),
    ...(options.video === true ? { tracks: [{ id: "caller-video", kind: "video" as const, track: new FakeVideoTrack() }] } : {}),
    statsPollers: [{ id: "s", source: "x", sample: () => ({ id: "rtt", provider: "none", latencyMs: 1 }) }],
    ...(options.interrupt === false ? {} : { interruptControllers: [{ id: "i", interrupt: () => {} }] })
  });
}

const TELEPHONY_CAPABILITIES = [
  "audio", "text", "data", "duplex", "serverWorkers", "telephony", "recording", "ingress", "egress", "handoff", "interruptionSignals"
] as const;
const TELEPHONY_PROTOCOLS = ["sip", "pstn", "rtp", "data-channel"] as const;

describe("F-L12-01 repro p1 and verify v01: the telephony kit no longer certifies its own declaration", () => {
  // p1 / v01 (a): one trunk, a fake room, no tracks, one stub stats poller, one stub interrupt sink. (p1 also
  // passed a secretProvider, which the telephony kit options do not take; it is left out here.)
  it("p1: with no driver and no media, the kit does not pass: it stops at media_sources, and every declared protocol and capability is unverified", async () => {
    const provider = telephony.createOmegaTelephonyRealtimeProvider({ trunks: [{ id: "trunk-1", direction: "inbound", numbers: ["+15550000000"] }] });
    const report = await telephony.runOmegaTelephonyRealtimeProviderConformance({ provider, binding: callBinding(provider) });
    expect(report.status).not.toBe("passed");
    expect(gate(report, "media_sources")).toMatchObject({ status: "failed", metadata: { observed: 0, required: 1 } });
    for (const name of TELEPHONY_PROTOCOLS) expect(statusOf(report, `protocol_probe:${name}`)).toBe("unverified");
    // R1-realtime-kits-c: the run stops before it sends its interrupt, so interruptionSignals has no evidence either.
    for (const name of TELEPHONY_CAPABILITIES) expect(statusOf(report, `capability_probe:${name}`)).toBe("unverified");
    expect(gate(report, "interrupt_propagation")).toMatchObject({ status: "skipped", metadata: { stoppedAt: "media_sources" } });
    expect(realtime.omegaRealtimeAdapterConformanceReportToReleaseEvidence(report)).toMatchObject({ passed: false });
    expect(realtime.omegaRealtimeAdapterConformanceReportToProofReceipt(report).status).toBe("failed");
  });

  it("p1: that report, as release evidence or as a proof receipt, fails a release that requires a ready realtime provider", async () => {
    const provider = telephony.createOmegaTelephonyRealtimeProvider({ trunks: [{ id: "trunk-1", direction: "inbound", numbers: ["+15550000000"] }] });
    // Only the media gate keeps this run from passing, so the probe gates alone must hold the release back.
    const report = await telephony.runOmegaTelephonyRealtimeProviderConformance({ provider, binding: callBinding(provider), requiredMediaSources: 0 });
    expect(report.gates.filter((item) => item.status === "failed")).toEqual([]);
    const policy = {
      id: "realtime-provider-ready",
      requireContract: false,
      requireContractPolicy: false,
      requirePromptVersion: false,
      requireFrameworkCheck: false,
      requireDeploymentTarget: false,
      requireEvalPass: false,
      requireWorkflowEvalPass: false,
      requireRealtimeProviderReady: true,
      requireSimulationPass: false,
      requireManualApproval: false,
      allowWarnings: false
    };
    const agent = { id: "desk", name: "Desk", instructions: "x", model: "no-model" };
    for (const evidence of [
      realtime.omegaRealtimeAdapterConformanceReportToReleaseEvidence(report),
      agentReleaseRealtimeProviderConformanceEvidenceFromProofReceipt(realtime.omegaRealtimeAdapterConformanceReportToProofReceipt(report))
    ]) {
      const release = createAgentReleaseRecord({ agent, environment: "production", policy, realtimeProviderConformanceEvidence: [evidence] });
      expect(release.gates.find((item) => item.id === "realtime_provider")).toMatchObject({ required: true, status: "failed" });
      expect(release.status).not.toBe("ready");
    }
  });

  it("v01 (b): requiredMediaSources still works when asked, and turning it off leaves the run unverified, not passed", async () => {
    const provider = telephony.createOmegaTelephonyRealtimeProvider();
    const asked = await telephony.runOmegaTelephonyRealtimeProviderConformance({ provider, binding: callBinding(provider), requiredMediaSources: 2 });
    expect(gate(asked, "media_sources")).toMatchObject({ status: "failed", metadata: { required: 2 } });
    const off = await telephony.runOmegaTelephonyRealtimeProviderConformance({ provider, binding: callBinding(provider), requiredMediaSources: 0 });
    expect(statusOf(off, "media_sources")).toBe("passed");
    expect(off.status).toBe("unverified");
  });

  it("verify H2: the one media source the kit requires by default is audio, so a call binding with only a video source fails media_sources", async () => {
    const provider = telephony.createOmegaTelephonyRealtimeProvider();
    const videoOnly = await telephony.runOmegaTelephonyRealtimeProviderConformance({ provider, binding: callBinding(provider, { video: true }) });
    expect(gate(videoOnly, "media_sources")).toMatchObject({ status: "failed", metadata: { observed: 0, required: 1, kind: "audio", mediaSourceCount: 1 } });
    const withAudio = await telephony.runOmegaTelephonyRealtimeProviderConformance({ provider, binding: callBinding(provider, { audio: true }) });
    expect(gate(withAudio, "media_sources")).toMatchObject({ status: "passed", metadata: { observed: 1, required: 1, kind: "audio" } });
  });

  it("v01 (c): a provider that declares recording and handoff false fails coverage and gets no probe gate for them", async () => {
    const honest = telephony.createOmegaTelephonyRealtimeProvider({ capabilities: { recording: false, handoff: false } });
    const report = await telephony.runOmegaTelephonyRealtimeProviderConformance({ provider: honest, binding: callBinding(honest, { audio: true }) });
    expect(gate(report, "capability_coverage")).toMatchObject({ status: "failed", metadata: { missingCapabilities: ["recording", "handoff"] } });
    expect(gate(report, "capability_probe:recording")).toBeUndefined();
    expect(gate(report, "capability_probe:handoff")).toBeUndefined();
  });

  it("v01 (d): the room provider's defaults are unverified the same way", async () => {
    const room = createOmegaRoomRealtimeProvider({});
    const phone = telephony.createOmegaTelephonyRealtimeProvider();
    // The room kit wants one audio source too (R1-realtime-kits-b): without it the run is failed.
    const noAudio = await runOmegaRoomRealtimeProviderConformance({ provider: room, binding: callBinding(phone) });
    expect([noAudio.status, statusOf(noAudio, "media_sources")]).toEqual(["failed", "failed"]);
    const report = await runOmegaRoomRealtimeProviderConformance({ provider: room, binding: callBinding(phone, { audio: true }) });
    expect(statusOf(report, "media_sources")).toBe("passed");
    expect(report.status).toBe("unverified");
    for (const name of ["webrtc", "sip", "data-channel"]) expect(statusOf(report, `protocol_probe:${name}`)).toBe("unverified");
    for (const name of ["video", "browserClient", "telephony", "recording", "handoff"]) expect(statusOf(report, `capability_probe:${name}`)).toBe("unverified");
  });

  it("v01 (e): the base adapter with the telephony descriptor and no requirements is unverified, and its receipt is not passed", async () => {
    const provider = telephony.createOmegaTelephonyRealtimeProvider();
    const report = await realtime.runOmegaRealtimeAdapterConformance({ descriptor: provider.roomProvider.adapter.descriptor, binding: callBinding(provider) });
    expect(statusOf(report, "protocol_coverage")).toBe("passed");
    expect(statusOf(report, "runtime_coverage")).toBe("passed");
    expect(report.status).toBe("unverified");
    expect(realtime.omegaRealtimeAdapterConformanceReportToProofReceipt(report).status).toBe("failed");
  });
});

/**
 * A phone system with one working piece per telephony capability and protocol. A probe exercises its
 * piece; `remove(name)` takes that piece away, which is the mutant the kit must catch.
 */
class FakePhoneSystem {
  private readonly removed = new Set<string>();
  private readonly recordings = new Map<string, Uint8Array>();
  remove(name: string): this { this.removed.add(name); return this; }
  has(name: string): boolean { return !this.removed.has(name); }
  record(callId: string, audio: Uint8Array): void { if (this.has("recording")) this.recordings.set(callId, audio.slice()); }
  replay(callId: string): Uint8Array | undefined { return this.recordings.get(callId); }
  transfer(callId: string, target: string): { readonly state: "transferred" | "failed"; readonly target?: string } {
    return this.has("handoff") ? { state: "transferred", target } : { state: "failed" };
  }
  dial(number: string): "answered" | "no-route" { return this.has("pstn") && number.startsWith("+") ? "answered" : "no-route"; }
  exercise(name: string): { readonly ok: boolean; readonly summary: string } {
    return this.has(name) ? { ok: true, summary: `${name} answered` } : { ok: false, summary: `${name} is gone` };
  }
}

describe("F-L12-01 mutation test: a probe per telephony capability and protocol", () => {
  let live: LoopbackSipUas;
  let rejecting: LoopbackSipUas;
  let mute: LoopbackSipUas;
  beforeAll(async () => {
    [live, rejecting, mute] = await Promise.all([
      startLoopbackSipUas(),
      startLoopbackSipUas({ answer: 503 }),
      startLoopbackSipUas({ echoRtp: false })
    ]);
  });
  afterAll(async () => {
    await Promise.all([live, rejecting, mute].map((uas) => uas.close()));
  });

  function probesFor(phone: FakePhoneSystem): { capabilityProbes: OmegaRealtimeCapabilityProbes; protocolProbes: OmegaRealtimeProtocolProbes } {
    const call = (uas: LoopbackSipUas, rtp?: { readonly packets: number; readonly intervalMs: number }) =>
      telephony.createOmegaSipSignalingProbe({ host: uas.host, port: uas.port, to: "desk", timeoutMs: 2000, ...(rtp !== undefined ? { rtp } : {}) });
    const generic = (name: string): OmegaRealtimeConformanceProbe => () => phone.exercise(name);
    return {
      capabilityProbes: {
        audio: realtime.createOmegaRealtimeMediaFrameProbe({
          kind: "audio",
          frames: () => phone.has("audio") ? [{ kind: "audio", data: new Uint8Array(160).fill(0xff), mimeType: "audio/pcmu" }] : []
        }),
        text: generic("text"),
        data: realtime.createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }),
        duplex: generic("duplex"),
        serverWorkers: generic("serverWorkers"),
        telephony: call(phone.has("telephony") ? live : rejecting),
        recording: () => {
          const audio = new Uint8Array([1, 2, 3, 4]);
          phone.record("call-1", audio);
          const replayed = phone.replay("call-1");
          return { ok: replayed !== undefined && replayed.join() === audio.join(), summary: replayed === undefined ? "nothing was recorded" : "one recording replayed" };
        },
        ingress: generic("ingress"),
        egress: generic("egress"),
        handoff: () => {
          const transfer = phone.transfer("call-1", "sip:agent@127.0.0.1");
          return { ok: transfer.state === "transferred", summary: `transfer ${transfer.state}` };
        }
      },
      protocolProbes: {
        sip: call(phone.has("sip") ? live : rejecting),
        pstn: () => ({ ok: phone.dial("+15550000000") === "answered", summary: `dial ${phone.dial("+15550000000")}` }),
        rtp: call(phone.has("rtp") ? live : mute, { packets: 3, intervalMs: 5 }),
        "data-channel": realtime.createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
      }
    };
  }

  async function run(phone: FakePhoneSystem) {
    const provider = telephony.createOmegaTelephonyRealtimeProvider({ trunks: [{ id: "trunk-1", direction: "inbound" }] });
    const room = new FakeRoom(phone.has("data-channel") && phone.has("data"));
    const binding = callBinding(provider, { room, audio: true, interrupt: phone.has("interruptionSignals") });
    return telephony.runOmegaTelephonyRealtimeProviderConformance({ provider, binding, ...probesFor(phone) });
  }

  it("with every piece working, every gate passes and the kit is ready", async () => {
    const report = await run(new FakePhoneSystem());
    expect(report.gates.filter((item) => item.status !== "passed").map((item) => [item.id, item.status, item.summary])).toEqual([]);
    expect(report.status).toBe("passed");
    expect(realtime.omegaRealtimeAdapterConformanceReportToReleaseEvidence(report)).toMatchObject({
      passed: true,
      metadata: {
        verifiedProtocols: [...TELEPHONY_PROTOCOLS],
        verifiedCapabilities: ["audio", "text", "data", "duplex", "serverWorkers", "telephony", "recording", "ingress", "egress", "handoff", "interruptionSignals"]
      }
    });
  });

  const pieces: readonly { readonly name: string; readonly gates: readonly string[] }[] = [
    ...TELEPHONY_CAPABILITIES.map((name) => ({ name, gates: [`capability_probe:${name}`] })),
    ...TELEPHONY_PROTOCOLS.map((name) => ({ name, gates: [`protocol_probe:${name}`] }))
  ].map((piece) =>
    // One fake room carries both the data capability and the data-channel protocol, so removing it fails both.
    piece.name === "data" || piece.name === "data-channel"
      ? { ...piece, gates: ["capability_probe:data", "protocol_probe:data-channel"] }
      : piece
  );

  for (const piece of pieces) {
    it(`removing ${piece.name} fails ${piece.gates.join(" and ")}, and nothing else, so the kit is not ready`, async () => {
      const report = await run(new FakePhoneSystem().remove(piece.name));
      const notPassed = report.gates.filter((item) => item.status !== "passed").map((item) => item.id);
      if (piece.name === "interruptionSignals") {
        // With no interrupt sink the kit sends no interrupt, so the capability has no evidence at all.
        expect(notPassed).toEqual(["interrupt_propagation", "capability_probe:interruptionSignals"]);
        expect(statusOf(report, "capability_probe:interruptionSignals")).toBe("unverified");
      } else if (piece.name === "data" || piece.name === "data-channel") {
        // The stats and interrupt events go out through the same room, so they fail with the data channel.
        expect(notPassed).toEqual([
          "transport_stats", "interrupt_propagation", "capability_probe:data", "capability_probe:interruptionSignals", "protocol_probe:data-channel"
        ]);
        expect(gate(report, "interrupt_propagation")?.summary).toContain("the room has no data channel");
        for (const id of notPassed) expect(statusOf(report, id)).toBe("failed");
      } else {
        expect(notPassed).toEqual([...piece.gates]);
        for (const id of piece.gates) expect(statusOf(report, id)).toBe("failed");
      }
      expect(report.status).not.toBe("passed");
    });
  }
});

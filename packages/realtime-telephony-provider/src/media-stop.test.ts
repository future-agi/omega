// R1-realtime-kits-c: a telephony kit run with no audio source stops at
// media_sources before it serves, so the SIP probe places no call: the loopback SIP UAS on 127.0.0.1
// receives nothing. Through the package kit and through the kit CLI; the controls with the call's audio
// place the call.
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createRealtimeRoomDataChannelAdapter,
  OmegaRuntime,
  ProviderRegistry,
  type ModelProvider,
  type ModelResponse,
  type RealtimeRoomMediaKind
} from "@omega/core";
import type { OmegaRealtimeProviderConformanceKitOptions } from "@omega/realtime-adapter";
import { realtimeProviderKitCli } from "@omega/realtime-adapter/cli";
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
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

class FakeTrack {
  constructor(readonly id: string, readonly kind: RealtimeRoomMediaKind) {}
  on(): this { return this; }
  off(): this { return this; }
}

/** A phone line that declares only what the SIP probe exercises: the `sip` protocol and the telephony capability. */
const provider = telephony.createOmegaTelephonyRealtimeProvider({
  id: "phone-line",
  protocols: ["sip"],
  capabilities: {
    audio: false, text: false, data: false, duplex: false, serverWorkers: false, recording: false,
    ingress: false, egress: false, handoff: false, interruptionSignals: false
  }
});

function callBinding(kind: RealtimeRoomMediaKind) {
  return provider.createCallBinding({
    adapter: createRealtimeRoomDataChannelAdapter({
      allowAnyParticipant: true,
      room: new FakeRoom(),
      agent: { id: "desk", name: "Desk", instructions: "x", model: "no-model" },
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new NoModel()) }),
      sessionId: "media-stop"
    }),
    call: { id: "call-1", direction: "inbound" },
    tracks: [{ id: `caller-${kind}`, kind, track: new FakeTrack(`caller-${kind}`, kind) }],
    statsPollers: [{ id: "call-stats", source: "call", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 20 }) }],
    interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
  });
}

describe("telephony kit with no audio source: no SIP call", () => {
  let uas: LoopbackSipUas;
  beforeAll(async () => { uas = await startLoopbackSipUas(); });
  afterAll(async () => { await uas.close(); });

  const sipProbe = () => telephony.createOmegaSipSignalingProbe({ host: uas.host, port: uas.port, to: "desk", timeoutMs: 2000 });
  const requirements = { requiredProtocols: ["sip"], requiredRuntimes: ["server", "telephony"], requiredCapabilities: ["telephony"] } as const;

  it("the package kit stops at media_sources: the UAS receives no request, and the sip gate says it was not run", async () => {
    uas.methods.length = 0;
    const report = await telephony.runOmegaTelephonyRealtimeProviderConformance({
      provider, binding: callBinding("video"), ...requirements,
      capabilityProbes: { telephony: sipProbe() }, protocolProbes: { sip: sipProbe() }
    });
    expect(uas.methods).toEqual([]);
    expect(report.status).toBe("failed");
    expect(report.gates.find((gate) => gate.id === "protocol_probe:sip")).toMatchObject({ status: "unverified", metadata: { stoppedAt: "media_sources" } });
  });

  it("with the call's audio the package kit places the calls and passes (control)", async () => {
    uas.methods.length = 0;
    const report = await telephony.runOmegaTelephonyRealtimeProviderConformance({
      provider, binding: callBinding("audio"), ...requirements, stats: false, interrupt: false,
      capabilityProbes: { telephony: sipProbe() }, protocolProbes: { sip: sipProbe() }
    });
    expect(uas.methods.filter((method) => method === "INVITE").length).toBeGreaterThanOrEqual(2);
    expect(report.gates.find((gate) => gate.id === "protocol_probe:sip")?.status).toBe("passed");
  });

  async function kitCli(kind: RealtimeRoomMediaKind) {
    const options: OmegaRealtimeProviderConformanceKitOptions = {
      provider: provider.roomProvider.adapter,
      binding: callBinding(kind),
      requiredMediaSources: 1,
      requiredMediaKind: "audio",
      requiredStatsPollers: 1,
      requiredInterruptSinks: 1,
      ...requirements,
      capabilityProbes: { telephony: sipProbe() },
      protocolProbes: { sip: sipProbe() }
    };
    const key = "omega.test.r1-realtime-kits-c.phone-kit";
    const slot = globalThis as unknown as Record<symbol, unknown>;
    slot[Symbol.for(key)] = () => options;
    let stdout = "";
    try {
      const moduleRef = `data:text/javascript;base64,${Buffer.from(`export default () => globalThis[Symbol.for("${key}")]();\n`).toString("base64")}`;
      const code = await realtimeProviderKitCli(["run", moduleRef], { cwd: tmpdir(), env: {}, stdout: { write(chunk: string) { stdout += chunk; } } });
      return { code, stdout };
    } finally {
      delete slot[Symbol.for(key)];
    }
  }

  it("through the kit CLI: exits 1 with the missing audio source named, and the UAS receives no request", async () => {
    uas.methods.length = 0;
    const { code, stdout } = await kitCli("video");
    expect(code).toBe(1);
    expect(stdout).toContain("\nMissing media source 1 of 1: kind \"audio\". Add a track or frame source of kind \"audio\" to the binding's tracks or frameSources, such as the caller's microphone track.\n");
    expect(stdout).toContain("\nNot verified: capability_probe:telephony, protocol_probe:sip\n");
    expect(uas.methods).toEqual([]);
  });

  it("through the kit CLI with the call's audio: exits 0 and the calls went out (control)", async () => {
    uas.methods.length = 0;
    const { code, stdout } = await kitCli("audio");
    expect(stdout).toMatch(/^Realtime provider kit: passed$/m);
    expect(code).toBe(0);
    expect(uas.methods).toContain("INVITE");
  });
});

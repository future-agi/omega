// R1-realtime-kits-c-d: a phone line's kit run that builds its call binding through
// bindingFactory stops that binding when the run ends, whether it stopped at media_sources (a call with
// only video) or passed (the call's audio): no listener stays on the call's tracks. A call binding passed
// as `binding` is the caller's and keeps running (control). The probes are stand-ins: this test is about
// the binding, and media-stop.test.ts places real SIP calls against a loopback UAS.
import { describe, expect, it } from "vitest";
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomMediaKind, type RealtimeTransportBinding } from "@omega/core";
import { runOmegaRealtimeProviderConformanceKit, type OmegaRealtimeProviderConformanceKitOptions } from "@omega/realtime-adapter";
import * as telephony from "./index.js";

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

/** A call track that counts the listeners still attached to it: one live subscription is two. */
class CountingTrack {
  private readonly listeners = new Set<unknown>();
  constructor(readonly id: string, readonly kind: RealtimeRoomMediaKind) {}
  on(_event: string, listener: unknown): this { this.listeners.add(listener); return this; }
  off(_event: string, listener: unknown): this { this.listeners.delete(listener); return this; }
  get live(): number { return this.listeners.size; }
}

const provider = telephony.createOmegaTelephonyRealtimeProvider({
  id: "phone-line",
  protocols: ["sip"],
  capabilities: {
    audio: false, text: false, data: false, duplex: false, serverWorkers: false, recording: false,
    ingress: false, egress: false, handoff: false, interruptionSignals: false
  }
});

function callBinding(track: CountingTrack): RealtimeTransportBinding {
  return provider.createCallBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent: { id: "desk", name: "Desk", instructions: "x", model: "none" } }),
    call: { id: "call-1", direction: "inbound" },
    tracks: [{ id: track.id, kind: track.kind, track }],
    statsPollers: [{ id: "call-stats", source: "call", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 20 }) }],
    interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
  });
}

const sipStandIn = () => ({ ok: true, summary: "stand-in SIP probe" });

function phoneKit(binding: Pick<OmegaRealtimeProviderConformanceKitOptions, "binding" | "bindingFactory">): OmegaRealtimeProviderConformanceKitOptions {
  return {
    provider: provider.roomProvider.adapter,
    ...binding,
    requiredMediaSources: 1,
    requiredMediaKind: "audio",
    requiredProtocols: ["sip"],
    requiredRuntimes: ["server", "telephony"],
    requiredCapabilities: ["telephony"],
    capabilityProbes: { telephony: sipStandIn },
    protocolProbes: { sip: sipStandIn }
  };
}

describe("a phone line's kit run stops the call binding its bindingFactory built", () => {
  it("a call with only video stops at media_sources and leaves no listener on the call's track", async () => {
    const video = new CountingTrack("call-video", "video");
    let liveAtBuild = -1;
    const result = await runOmegaRealtimeProviderConformanceKit(phoneKit({
      bindingFactory: () => { const binding = callBinding(video); liveAtBuild = video.live; return binding; }
    }));
    expect(result.report.gates.find((gate) => gate.id === "media_sources")?.status).toBe("failed");
    expect(liveAtBuild).toBe(2);
    expect(video.live).toBe(0);
  });

  it("a passing call run leaves no listener on the call's audio track", async () => {
    const audio = new CountingTrack("call-audio", "audio");
    let built: RealtimeTransportBinding | undefined;
    const result = await runOmegaRealtimeProviderConformanceKit(phoneKit({ bindingFactory: () => (built = callBinding(audio)) }));
    expect(result.status).toBe("passed");
    expect(built?.mediaSubscriptions.length).toBe(0);
    expect(audio.live).toBe(0);
  });

  it("a call binding passed in keeps its subscription (control)", async () => {
    const audio = new CountingTrack("call-audio", "audio");
    const binding = callBinding(audio);
    const result = await runOmegaRealtimeProviderConformanceKit(phoneKit({ binding }));
    expect(result.status).toBe("passed");
    expect(audio.live).toBe(2);
    binding.stop();
    expect(audio.live).toBe(0);
  });
});

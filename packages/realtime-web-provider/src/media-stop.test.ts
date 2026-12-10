// R1-realtime-kits-c: the web kit, like the room and telephony kits, stops at a
// failed media_sources before it serves: a browser binding with only a camera runs no probe, polls no
// stats and sends no interrupt. The control with the microphone runs all three.
import { describe, expect, it } from "vitest";
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomMediaKind } from "@omega/core";
import { createOmegaWebRealtimeBinding, createOmegaWebRealtimeProvider, runOmegaWebRealtimeProviderConformance } from "./index.js";

class FakeRoom {
  published = 0;
  readonly localParticipant = { publishData: async () => { this.published += 1; } };
  on(): this { return this; }
  off(): this { return this; }
}

const config = { id: "web-desk" };
const provider = createOmegaWebRealtimeProvider(config);

async function run(kind: RealtimeRoomMediaKind) {
  const room = new FakeRoom();
  const served = { probes: 0, statsSamples: 0, interrupts: 0 };
  const binding = createOmegaWebRealtimeBinding(config, {
    adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room, agent: { id: "a", name: "a", instructions: "x", model: "none" } }),
    tracks: [{ id: `browser-${kind}`, track: { id: `browser-${kind}`, kind, on: () => undefined, off: () => undefined } }],
    statsPollers: [{ id: "web-stats", sample: () => { served.statsSamples += 1; return { id: "rtt", provider: "fake", latencyMs: 5 }; } }],
    interruptControllers: [{ id: "barge-in", interrupt: () => { served.interrupts += 1; } }],
    autoStartMedia: false
  });
  const probe = () => { served.probes += 1; return { ok: true }; };
  const report = await runOmegaWebRealtimeProviderConformance({
    provider,
    binding,
    capabilityProbes: { audio: probe, text: probe },
    protocolProbes: { webrtc: probe }
  });
  return { report, served, published: room.published };
}

describe("runOmegaWebRealtimeProviderConformance: a camera alone stops the run before it serves", () => {
  it("runs no probe, polls no stats and sends no interrupt, and nothing goes out through the room", async () => {
    const { report, served, published } = await run("video");
    expect(report.gates.find((gate) => gate.id === "media_sources")?.status).toBe("failed");
    expect(served).toEqual({ probes: 0, statsSamples: 0, interrupts: 0 });
    expect(published).toBe(0);
    expect(report.gates.find((gate) => gate.id === "protocol_probe:webrtc")?.metadata).toMatchObject({ stoppedAt: "media_sources" });
  });

  it("with the microphone the run probes, polls and interrupts (control)", async () => {
    const { report, served } = await run("audio");
    expect(report.gates.find((gate) => gate.id === "media_sources")?.status).toBe("passed");
    expect(served).toEqual({ probes: 3, statsSamples: 1, interrupts: 1 });
  });
});

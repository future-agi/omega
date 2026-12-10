// R1-realtime-kits-c-d: a web kit run that builds its browser binding through
// bindingFactory stops that binding when the run ends, whether it stopped at media_sources (a camera
// alone) or passed (the microphone): no listener stays on the browser's tracks. A browser binding passed
// as `binding` is the caller's and keeps running (control).
import { describe, expect, it } from "vitest";
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomMediaKind, type RealtimeTransportBinding } from "@omega/core";
import { runOmegaRealtimeProviderConformanceKit, type OmegaRealtimeProviderConformanceKitOptions } from "@omega/realtime-adapter";
import { createOmegaWebRealtimeProvider } from "./index.js";

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

/** A browser track that counts the listeners still attached to it: one live subscription is two. */
class CountingTrack {
  private readonly listeners = new Set<unknown>();
  constructor(readonly id: string, readonly kind: RealtimeRoomMediaKind) {}
  on(_event: string, listener: unknown): this { this.listeners.add(listener); return this; }
  off(_event: string, listener: unknown): this { this.listeners.delete(listener); return this; }
  get live(): number { return this.listeners.size; }
}

const web = createOmegaWebRealtimeProvider({ id: "web-desk" });

function browserBinding(track: CountingTrack): RealtimeTransportBinding {
  return web.createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent: { id: "a", name: "a", instructions: "x", model: "none" } }),
    tracks: [{ id: track.id, track }],
    statsPollers: [{ id: "web-stats", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 5 }) }],
    interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
  });
}

const probe = () => ({ ok: true, summary: "stand-in probe" });

/** The web kit's requirements, with a probe for each item the web provider declares. */
function webKit(binding: Pick<OmegaRealtimeProviderConformanceKitOptions, "binding" | "bindingFactory">): OmegaRealtimeProviderConformanceKitOptions {
  const declared = web.roomProvider.adapter.descriptor;
  const capabilities = Object.entries(declared.capabilities).filter(([, value]) => value === true).map(([name]) => name);
  return {
    provider: web.roomProvider.adapter,
    ...binding,
    requiredMediaSources: 1,
    requiredMediaKind: "audio",
    requiredProtocols: [...declared.protocols],
    requiredRuntimes: [...declared.runtimes],
    requiredCapabilities: [],
    capabilityProbes: Object.fromEntries(capabilities.map((name) => [name, probe])),
    protocolProbes: Object.fromEntries(declared.protocols.map((name) => [name, probe]))
  };
}

describe("a web kit run stops the browser binding its bindingFactory built", () => {
  it("a camera alone stops at media_sources and leaves no listener on the camera", async () => {
    const camera = new CountingTrack("browser-camera", "video");
    let liveAtBuild = -1;
    const result = await runOmegaRealtimeProviderConformanceKit(webKit({
      bindingFactory: () => { const binding = browserBinding(camera); liveAtBuild = camera.live; return binding; }
    }));
    expect(result.report.gates.find((gate) => gate.id === "media_sources")?.status).toBe("failed");
    expect(liveAtBuild).toBe(2);
    expect(camera.live).toBe(0);
  });

  it("a passing run leaves no listener on the microphone", async () => {
    const mic = new CountingTrack("browser-mic", "audio");
    const result = await runOmegaRealtimeProviderConformanceKit(webKit({ bindingFactory: () => browserBinding(mic) }));
    expect(result.status).toBe("passed");
    expect(mic.live).toBe(0);
  });

  it("a browser binding passed in keeps its subscription (control)", async () => {
    const mic = new CountingTrack("browser-mic", "audio");
    const binding = browserBinding(mic);
    const result = await runOmegaRealtimeProviderConformanceKit(webKit({ binding }));
    expect(result.status).toBe("passed");
    expect(mic.live).toBe(2);
    binding.stop();
    expect(mic.live).toBe(0);
  });
});

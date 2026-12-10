// R1-realtime-kits-b (d): the room kit, like the web and telephony kits, requires one audio source by
// default. A binding without one, or no binding, fails media_sources with a summary that says how to
// supply it; a video track does not count; requiredMediaSources: 0 opts out. One case per property.
import { describe, expect, it } from "vitest";
import {
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomMediaKind,
  type RealtimeRoomMediaTrackEmitterLike,
  type RealtimeRoomMediaTrackLike
} from "@omega/core";
import { createOmegaRoomRealtimeProvider, runOmegaRoomRealtimeProviderConformance } from "./index.js";

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

function track(kind: RealtimeRoomMediaKind): RealtimeRoomMediaTrackLike & RealtimeRoomMediaTrackEmitterLike {
  return { kind, on: () => undefined, off: () => undefined };
}

const provider = createOmegaRoomRealtimeProvider({ id: "support-room" });

function binding(kinds: readonly RealtimeRoomMediaKind[], room = provider) {
  return room.createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent: { id: "a", name: "a", instructions: "x", model: "none" } }),
    autoStartMedia: false,
    participants: [{ peer: { identity: "caller" }, tracks: kinds.map((kind, index) => ({ id: `${kind}-${index}`, track: track(kind) })) }]
  });
}

const REMEDY = "Bind a track or frame source of kind \"audio\" (the binding's tracks or frameSources, such as the caller's microphone track), or pass requiredMediaSources: 0 for a binding with no media.";

async function mediaGate(options: Partial<Parameters<typeof runOmegaRoomRealtimeProviderConformance>[0]>) {
  const report = await runOmegaRoomRealtimeProviderConformance({ provider, stats: false, interrupt: false, ...options });
  return { report, gate: report.gates.find((item) => item.id === "media_sources") };
}

describe("runOmegaRoomRealtimeProviderConformance: one audio source by default", () => {
  it("a binding with no media fails media_sources, and the summary says how to supply the audio", async () => {
    const { report, gate } = await mediaGate({ binding: binding([]) });
    expect(gate).toMatchObject({
      status: "failed",
      summary: `Audio media source count 0 is below required count 1 (0 media source(s) of any kind). ${REMEDY}`,
      metadata: { observed: 0, required: 1, kind: "audio" }
    });
    expect(report.status).toBe("failed");
  });

  it("a camera track alone does not satisfy it", async () => {
    const { gate } = await mediaGate({ binding: binding(["video"]) });
    expect(gate).toMatchObject({ status: "failed", metadata: { observed: 0, required: 1, kind: "audio", mediaSourceCount: 1 } });
  });

  it("no binding at all fails media_sources at the start of the run instead of skipping it", async () => {
    const { report, gate } = await mediaGate({});
    expect(gate).toMatchObject({ status: "failed", summary: `No binding was passed, so there is no audio media source (1 required). ${REMEDY}` });
    expect(report.status).toBe("failed");
  });

  it("a microphone track passes it, and only the audio track is counted", async () => {
    const { gate } = await mediaGate({ binding: binding(["audio", "video"]) });
    expect(gate).toMatchObject({ status: "passed", metadata: { observed: 1, required: 1, kind: "audio", mediaSourceCount: 2 } });
  });

  it("requiredMediaSources: 0 is the opt-out for a room with no media, and requiredMediaKind still applies (control)", async () => {
    expect((await mediaGate({ binding: binding([]), requiredMediaSources: 0 })).gate?.status).toBe("passed");
    expect((await mediaGate({ binding: binding(["video"]), requiredMediaKind: "video" })).gate?.status).toBe("passed");
  });
});

// The rooms options page: the kit holds the provider to the package's defaults (the protocols and runtimes of
// the providers table, and the package's list of required capabilities), not to what the instance declares.
describe("runOmegaRoomRealtimeProviderConformance: the package's defaults are the requirements", () => {
  const narrow = createOmegaRoomRealtimeProvider({
    id: "narrow-room",
    protocols: ["webrtc", "data-channel"],
    runtimes: ["server"],
    capabilities: { video: false, telephony: false }
  });
  const coverage = async (options: Partial<Parameters<typeof runOmegaRoomRealtimeProviderConformance>[0]> = {}) => {
    const report = await runOmegaRoomRealtimeProviderConformance({ provider: narrow, binding: binding(["audio"], narrow), stats: false, interrupt: false, ...options });
    return Object.fromEntries(["protocol_coverage", "runtime_coverage", "capability_coverage"].map((id) => [id, report.gates.find((item) => item.id === id)]));
  };

  it("a provider configured with less fails the coverage gates; telephony is not on the room package's list", async () => {
    const gates = await coverage();
    expect(gates.protocol_coverage).toMatchObject({ status: "failed", metadata: { missingProtocols: ["sip"] } });
    expect(gates.runtime_coverage).toMatchObject({ status: "failed", metadata: { missingRuntimes: ["browser", "telephony"] } });
    expect(gates.capability_coverage).toMatchObject({ status: "failed", metadata: { missingCapabilities: ["video"] } });
  });

  it("requiredProtocols, requiredRuntimes and requiredCapabilities replace the defaults (control)", async () => {
    const gates = await coverage({ requiredProtocols: ["webrtc", "data-channel"], requiredRuntimes: ["server"], requiredCapabilities: ["audio", "data"] });
    expect(Object.values(gates).map((gate) => gate?.status)).toEqual(["passed", "passed", "passed"]);
  });
});

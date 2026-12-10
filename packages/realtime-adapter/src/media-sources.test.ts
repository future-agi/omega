// The media_sources gate counts the binding's sources. With requiredMediaKind it counts only the sources
// of that kind, so a kit that needs the caller's audio cannot be satisfied by a video track (F-L12-01
// verify H2). One case per property.
import { describe, expect, it } from "vitest";
import {
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomMediaKind,
  type RealtimeRoomMediaTrackEmitterLike,
  type RealtimeRoomMediaTrackLike,
  type RealtimeTransportAdapterFrameSourceBinding,
  type RealtimeTransportAdapterTrackBinding
} from "@omega/core";
import * as adapter from "./index.js";

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

/** A room SDK track; one with no `kind` leaves the binding's source to say what it carries. */
function track(kind?: RealtimeRoomMediaKind): RealtimeRoomMediaTrackLike & RealtimeRoomMediaTrackEmitterLike {
  const emitter = { on: () => undefined, off: () => undefined };
  return kind === undefined ? emitter : { ...emitter, kind };
}

const config: adapter.OmegaRealtimeAdapterConfig = { id: "media-desk", runtimes: ["server"], protocols: [] };

function frames(kind: RealtimeRoomMediaKind): RealtimeTransportAdapterFrameSourceBinding {
  return { id: `${kind}-frames`, kind, frames: (async function* () {})() };
}

async function mediaGate(
  media: { readonly tracks?: readonly RealtimeTransportAdapterTrackBinding[]; readonly frameSources?: readonly RealtimeTransportAdapterFrameSourceBinding[] },
  options: Pick<adapter.OmegaRealtimeAdapterConformanceOptions, "requiredMediaSources" | "requiredMediaKind">
) {
  const binding = adapter.createOmegaRealtimeAdapterBinding(config, {
    adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent: { id: "a", name: "a", instructions: "x", model: "none" } }),
    autoStartMedia: false,
    ...media
  });
  const report = await adapter.runOmegaRealtimeAdapterConformance({
    descriptor: adapter.createOmegaRealtimeAdapterDescriptor(config),
    binding,
    stats: false,
    interrupt: false,
    ...options
  });
  return report.gates.find((gate) => gate.id === "media_sources");
}

describe("media_sources and requiredMediaKind", () => {
  it("requiredMediaKind audio counts only audio sources: a video source does not satisfy it", async () => {
    expect(await mediaGate({ frameSources: [frames("video")] }, { requiredMediaSources: 1, requiredMediaKind: "audio" })).toMatchObject({
      status: "failed",
      summary: "Audio media source count 0 is below required count 1 (1 media source(s) of any kind). Bind a track or frame source of kind \"audio\" (the binding's tracks or frameSources, such as the caller's microphone track), or pass requiredMediaSources: 0 for a binding with no media.",
      metadata: { observed: 0, required: 1, kind: "audio", mediaSourceCount: 1 }
    });
    expect(await mediaGate({ frameSources: [frames("video"), frames("audio")] }, { requiredMediaSources: 1, requiredMediaKind: "audio" })).toMatchObject({
      status: "passed",
      metadata: { observed: 1, required: 1, kind: "audio", mediaSourceCount: 2 }
    });
  });

  it("a track source with no kind of its own is counted by its track's kind", async () => {
    const tracks = [{ id: "mic", track: track("audio") }, { id: "camera", track: track("video") }];
    expect(await mediaGate({ tracks }, { requiredMediaSources: 1, requiredMediaKind: "video" })).toMatchObject({
      status: "passed",
      metadata: { observed: 1, kind: "video", mediaSourceCount: 2 }
    });
    expect(await mediaGate({ tracks: [{ id: "unknown", track: track() }] }, { requiredMediaSources: 1, requiredMediaKind: "audio" })).toMatchObject({
      status: "failed",
      metadata: { observed: 0, mediaSourceCount: 1 }
    });
  });

  it("without requiredMediaKind every source counts, whatever its kind (control)", async () => {
    expect(await mediaGate({ frameSources: [frames("video")] }, { requiredMediaSources: 1 })).toMatchObject({
      status: "passed",
      metadata: { observed: 1, required: 1 }
    });
  });
});

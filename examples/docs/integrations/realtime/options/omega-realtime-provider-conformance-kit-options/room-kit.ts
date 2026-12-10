// A room provider's kit module, as the kit CLI loads one (`--export` picks the export). `cameraOnly` and
// `withMicrophone` hold the room to one "audio" source, as the room, telephony and web kits do by default;
// `cameraNoRequirement` leaves requiredMediaSources out and `cameraNoMedia` sets it to 0. `served` counts
// what a run does with the room: the frame streams the audio probe opens, the stats samples and the
// interrupts. `listenersLeft` counts the listeners still on the caller's tracks of the latest binding.
import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaRealtimeDataChannelProbe, createOmegaRealtimeMediaFrameProbe, type OmegaRealtimeProviderConformanceKitOptions } from "@omega/realtime-adapter";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";
import { FakeMicTrack, FakeRoom, FakeSdkTrack } from "../../fake-room.ts";

export const served = { frames: 0, stats: 0, interrupts: 0 };
let latestTracks: (FakeSdkTrack | FakeMicTrack)[] = [];
export const listenersLeft = () => latestTracks.reduce((sum, track) => sum + track.listenerCount("frame") + track.listenerCount("ended"), 0);

const deskRoom = createOmegaRoomRealtimeProvider({
  id: "desk-room",
  provider: "example-rooms",
  runtimes: ["server"],
  protocols: ["data-channel"],
  capabilities: {
    video: false, text: false, duplex: false, browserClient: false, serverWorkers: false, telephony: false,
    recording: false, ingress: false, egress: false, handoff: false
  }
});
const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };

function kit(withMicrophone: boolean, media: "audio" | "unset" | "none" = "audio"): OmegaRealtimeProviderConformanceKitOptions {
  const tracks = [
    { id: "caller-camera", track: new FakeSdkTrack("caller-camera", "video") },
    ...(withMicrophone ? [{ id: "caller-mic", track: new FakeMicTrack("caller-mic", "caller") }] : [])
  ];
  latestTracks = tracks.map((item) => item.track);
  return {
    provider: deskRoom.adapter,
    bindingFactory: () => deskRoom.createBinding({
      adapter: createRealtimeRoomDataChannelAdapter({ allowedParticipantIdentities: ["caller"], room: new FakeRoom(), agent }),
      participants: [{ peer: { identity: "caller" }, tracks }],
      statsPollers: [{ id: "room-stats", sample: () => { served.stats += 1; return { id: "rtt", provider: "example-rooms", latencyMs: 40 }; } }],
      interruptControllers: [{ id: "barge-in", interrupt: () => { served.interrupts += 1; } }]
    }),
    ...(media === "audio" ? { requiredMediaSources: 1, requiredMediaKind: "audio" as const } : media === "none" ? { requiredMediaSources: 0 } : {}),
    requiredStatsPollers: 1,
    requiredInterruptSinks: 1,
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "data", "interruptionSignals"],
    capabilityProbes: {
      audio: createOmegaRealtimeMediaFrameProbe({
        kind: "audio",
        frames: () => { served.frames += 1; return [{ kind: "audio", data: new TextEncoder().encode("hello") }]; }
      }),
      data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
    },
    protocolProbes: { "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) }
  };
}

export const cameraOnly = () => kit(false);
export const withMicrophone = () => kit(true);
export const cameraNoRequirement = () => kit(false, "unset");
export const cameraNoMedia = () => kit(false, "none");

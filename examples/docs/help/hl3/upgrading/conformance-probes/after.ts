import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaRealtimeDataChannelProbe, createOmegaRealtimeMediaFrameProbe } from "@omega/realtime-adapter";
import { createOmegaRoomRealtimeProvider, runOmegaRoomRealtimeProviderConformance } from "@omega/realtime-room-provider";
import { callerMicrophone, deskAgent, microphoneFrames, standInRoom } from "./support-room.ts";

export async function main() {
  const provider = createOmegaRoomRealtimeProvider({
    id: "support-room",
    runtimes: ["server"],
    protocols: ["data-channel"],
    capabilities: {
      audio: true, data: true, interruptionSignals: true,
      video: false, text: false, duplex: false, browserClient: false, serverWorkers: false, telephony: false,
      recording: false, ingress: false, egress: false, handoff: false
    }
  });
  const binding = provider.createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ allowedParticipantIdentities: ["caller"], room: standInRoom(), agent: deskAgent }),
    participants: [{ peer: { identity: "caller" }, tracks: [{ id: "caller-mic", track: callerMicrophone() }] }],
    autoStartMedia: false,
    statsPollers: [{ id: "room-stats", sample: () => ({ latencyMs: 42 }) }],
    interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
  });
  const report = await runOmegaRoomRealtimeProviderConformance({
    provider,
    binding,
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "data", "interruptionSignals"],
    capabilityProbes: {
      audio: createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: microphoneFrames }),
      data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
    },
    protocolProbes: { "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) }
  });
  return report.status;
}

if (process.argv[1] === import.meta.filename) console.log(await main());

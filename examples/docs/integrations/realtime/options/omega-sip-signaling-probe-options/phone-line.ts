// Certify a phone line with the conformance kit: a real SIP call is the evidence for `sip`, `rtp` and
// `telephony`, one frame of the caller's audio for `audio`, and one data-channel command for `data`
// and `data-channel`.
import {
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike,
  type RealtimeRoomMediaTrackEmitterLike,
  type RealtimeRoomMediaTrackLike
} from "@omega/core";
import {
  createOmegaRealtimeDataChannelProbe,
  createOmegaRealtimeMediaFrameProbe,
  runOmegaRealtimeProviderConformanceKit
} from "@omega/realtime-adapter";
import { createOmegaSipSignalingProbe, createOmegaTelephonyRealtimeProvider } from "@omega/realtime-telephony-provider";

export interface PhoneLine {
  readonly room: RealtimeRoomLike;
  readonly callerTrack: RealtimeRoomMediaTrackLike & RealtimeRoomMediaTrackEmitterLike;
  readonly callerAudio: () => AsyncIterable<unknown>;
  readonly sip: { readonly host: string; readonly port: number; readonly password: string };
}

export function certifyPhoneLine(line: PhoneLine) {
  const phone = createOmegaTelephonyRealtimeProvider({
    id: "front-desk",
    protocols: ["sip", "rtp", "data-channel"], // (1)
    capabilities: { recording: false, handoff: false }
  });
  const call = createOmegaSipSignalingProbe({
    host: line.sip.host, // (2)
    port: line.sip.port,
    to: "echo",
    username: "front-desk",
    password: line.sip.password, // (3)
    timeoutMs: 5000,
    rtp: { packets: 5, intervalMs: 20, minReceived: 1 } // (4)
  });
  const data = createOmegaRealtimeDataChannelProbe({ participantIdentity: "+15550100" });
  return runOmegaRealtimeProviderConformanceKit({
    provider: phone.roomProvider.adapter,
    binding: phone.createCallBinding({
      adapter: createRealtimeRoomDataChannelAdapter({
        room: line.room,
        allowedParticipantIdentities: ["+15550100"],
        agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
      }),
      call: { id: "probe-call", direction: "inbound", from: "+15550100", to: "+15550199" },
      tracks: [{ id: "caller", kind: "audio", track: line.callerTrack }], // (5)
      interruptControllers: [{ id: "player", interrupt: () => {} }]
    }),
    requiredProtocols: ["sip", "rtp", "data-channel"],
    requiredRuntimes: ["server", "telephony"],
    requiredCapabilities: ["audio", "telephony", "data", "interruptionSignals"],
    requiredMediaSources: 1,
    requiredMediaKind: "audio", // (6)
    stats: false,
    protocolProbes: { sip: call, rtp: call, "data-channel": data },
    capabilityProbes: {
      telephony: call,
      audio: createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: line.callerAudio, minBytes: 160 }), // (7)
      data
    },
    probeTimeoutMs: 8000 // (8)
  });
}

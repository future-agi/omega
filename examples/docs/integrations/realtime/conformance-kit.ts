// Certify the room provider: the conformance kit resolves its credentials, builds a binding, polls
// transport stats, sends one interrupt, runs one probe per declared capability and protocol, and checks
// each step as a gate.
import {
  createEnvironmentOmegaSecretProvider,
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike
} from "@omega/core";
import { createOmegaRealtimeDataChannelProbe, runOmegaRealtimeProviderConformanceKit } from "@omega/realtime-adapter";
import { roomProvider } from "./room-provider.ts";

export async function certify(room: RealtimeRoomLike) {
  return runOmegaRealtimeProviderConformanceKit({
    provider: roomProvider.adapter, // (1)
    secretProvider: createEnvironmentOmegaSecretProvider(), // (2)
    bindingFactory: ({ credentialResolution }) => // (3)
      roomProvider.createBinding({
        adapter: createRealtimeRoomDataChannelAdapter({
          room,
          allowedParticipantIdentities: ["caller"],
          agent: { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" }
        }),
        ...(credentialResolution !== undefined ? { credentialResolution } : {}),
        credentialPolicy: { allowBlocked: true }, // (4)
        statsPollers: [{ id: "room-stats", sample: () => ({ latencyMs: 42, jitterMs: 3 }) }],
        interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
      }),
    requireReadyCredentials: true, // (5)
    requiredStatsPollers: 1,
    requiredInterruptSinks: 1,
    // A fake room proves only the data channel; the room's other declared capabilities stay
    // unverified until a probe exercises them against the vendor, or they are declared false.
    capabilityProbes: { data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) }, // (6)
    protocolProbes: { "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) }
  });
}

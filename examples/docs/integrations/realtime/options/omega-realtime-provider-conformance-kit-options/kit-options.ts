// OmegaRealtimeProviderConformanceKitOptions beyond the basics: what the kit requires, what it
// checks for, and how it labels its evidence.
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomLike } from "@omega/core";
import { runOmegaRealtimeProviderConformanceKit } from "@omega/realtime-adapter";
import { createOmegaWebRealtimeProvider } from "@omega/realtime-web-provider";

export async function main(room: RealtimeRoomLike) {
  const web = createOmegaWebRealtimeProvider({ id: "browser-desk" });
  const binding = web.createBinding({ // (1)
    adapter: createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      agent: { id: "desk", name: "Desk", instructions: "x", model: "openai:gpt-4o-mini" }
    }),
    statsPollers: [{ id: "webrtc-stats", sample: () => [{ latencyMs: 30 }, { latencyMs: 35 }] }],
    interruptControllers: [{ id: "player", interrupt: () => {} }]
  });
  return runOmegaRealtimeProviderConformanceKit({
    provider: web.roomProvider.adapter,
    binding,
    requiredProtocols: ["webrtc", "data-channel"], // (2)
    requiredRuntimes: ["browser", "server"],
    requiredCapabilities: ["audio", "telephony"],
    stats: { minSamples: 3 }, // (3)
    interrupt: { reason: "kit barge-in", expectedSinkIds: ["player", "recorder"] }, // (4)
    forbiddenSubstrings: ["internal-hostname"], // (5)
    checkedAt: "2026-09-25T09:00:00.000Z", // (6)
    releaseEvidence: { id: "browser-desk-kit", uri: "s3://evidence/browser-desk.json" },
    proofReceipt: { surface: "web-realtime" },
    packageId: "@acme/omega-web-room",
    adapterFamily: "web-provider",
    metadata: { ci: "nightly" }
  });
}

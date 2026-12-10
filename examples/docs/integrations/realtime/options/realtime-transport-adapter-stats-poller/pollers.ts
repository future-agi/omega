// Three stats pollers on one binding: your own, an idle one, and the telephony package's helper.
import type { RealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";
import { createOmegaTelephonyStatsPoller } from "@omega/realtime-telephony-provider";

export function pollOnce(adapter: RealtimeRoomDataChannelAdapter, readSfu: () => { rttMs: number; jitterMs: number }) {
  const binding = createOmegaRoomRealtimeProvider({ id: "desk-room" }).createBinding({
    adapter,
    peer: { identity: "caller-ana" },
    metadata: { deployment: "blue" },
    statsPollers: [
      {
        id: "sfu", // (1)
        source: "sfu-api", // (2)
        metadata: { region: "eu" }, // (3)
        sample: () => { // (4)
          const stats = readSfu();
          return { latencyMs: stats.rttMs, jitterMs: stats.jitterMs };
        }
      },
      { id: "idle", sample: () => undefined }, // (5)
      createOmegaTelephonyStatsPoller({ // (6)
        id: "sip",
        trunkId: "eu-inbound",
        callId: "call-555",
        sample: () => [{ packetLoss: 0.01 }, { packetLoss: 0.02 }]
      })
    ]
  });
  return binding.pollTransportStats(); // (7)
}

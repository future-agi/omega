import { createRealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaRoomRealtimeProvider, runOmegaRoomRealtimeProviderConformance } from "@omega/realtime-room-provider";
import { callerMicrophone, deskAgent, standInRoom } from "./support-room.ts";

export async function main() {
  const provider = createOmegaRoomRealtimeProvider({ id: "support-room" });
  const binding = provider.createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ allowedParticipantIdentities: ["caller"], room: standInRoom(), agent: deskAgent }),
    participants: [{ peer: { identity: "caller" }, tracks: [{ id: "caller-mic", track: callerMicrophone() }] }],
    autoStartMedia: false,
    statsPollers: [{ id: "room-stats", sample: () => ({ latencyMs: 42 }) }],
    interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
  });
  const report = await runOmegaRoomRealtimeProviderConformance({ provider, binding });
  return report.status; // expects "passed"
}

if (process.argv[1] === import.meta.filename) console.log(await main());

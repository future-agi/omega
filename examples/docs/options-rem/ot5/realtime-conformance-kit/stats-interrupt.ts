// The kit's `stats` and `interrupt` options: how many transport-stats samples the poll must return,
// and which interrupt sinks the test interrupt must reach, with what reason.
import {
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike
} from "@omega/core";
import {
  runOmegaRealtimeProviderConformanceKit,
  type OmegaRealtimeProviderConformanceKitOptions as KitOptions
} from "@omega/realtime-adapter";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

export async function main(room: RealtimeRoomLike) {
  const reasons: string[] = [];
  const provider = createOmegaRoomRealtimeProvider({ id: "desk-room" });
  const binding = provider.createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({
      room,
      allowedParticipantIdentities: ["caller"],
      agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
    }),
    statsPollers: [{
      id: "webrtc-stats",
      sample: () => [{ latencyMs: 30 }, { latencyMs: 35 }] // (1)
    }],
    interruptControllers: [{
      id: "player",
      interrupt: ({ options }) => { reasons.push(options.reason ?? ""); } // (2)
    }]
  });
  const certify = (options: Pick<KitOptions, "stats" | "interrupt">) =>
    runOmegaRealtimeProviderConformanceKit({ provider: provider.adapter, binding, ...options });

  const runs = {
    defaults: await certify({}), // (3)
    twoSamples: await certify({
      stats: { minSamples: 2 },
      interrupt: { reason: "barge-in drill" }
    }),
    threeSamples: await certify({
      stats: { minSamples: 3 }, // (4)
      interrupt: { expectedSinkIds: ["player", "recorder"] } // (5)
    }),
    skipped: await certify({ stats: false, interrupt: false }) // (6)
  };
  return { runs, reasons };
}

if (process.argv[1] === import.meta.filename) {
  const { quietRoom } = await import("./room.ts");
  await main(quietRoom());
}

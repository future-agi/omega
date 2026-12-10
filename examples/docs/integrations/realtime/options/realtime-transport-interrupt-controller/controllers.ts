// Interrupt controllers: what your player hears about when an answer is interrupted.
import type { RealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

export function bindPlayer(adapter: RealtimeRoomDataChannelAdapter, stopPlayback: (line: string) => void) {
  return createOmegaRoomRealtimeProvider({ id: "desk-room" }).createBinding({
    adapter,
    call: { id: "call-7", direction: "inbound" }, // (1)
    interruptControllers: [
      {
        id: "player", // (2)
        peer: { identity: "agent-voice" }, // (3)
        metadata: { device: "speaker" },
        interrupt: ({ event, options, peer, call }) => { // (4)
          stopPlayback(`${event.kind} ${options.source}: ${options.reason} (${peer?.identity}, ${call?.id})`);
        }
      },
      { interrupt: () => { stopPlayback("captions cleared"); } } // (5)
    ]
  });
}

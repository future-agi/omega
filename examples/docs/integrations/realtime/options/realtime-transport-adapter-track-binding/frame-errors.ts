// Media whose frames can fail: each listener rejection and failed frame source reaches one handler.
import { EventEmitter } from "node:events";
import type { RealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

type SdkTrack = { on(event: string, listener: (...args: unknown[]) => void): unknown };

export function bindGuarded(
  adapter: RealtimeRoomDataChannelAdapter,
  mic: SdkTrack,
  recording: AsyncIterable<unknown>,
  onError: (error: Error) => void
) {
  const relay = new EventEmitter({ captureRejections: true }); // (1)
  relay.on("error", onError); // (2)
  mic.on("frame", (...args) => relay.emit("frame", ...args)); // (3)
  mic.on("ended", (...args) => relay.emit("ended", ...args));
  const binding = createOmegaRoomRealtimeProvider({ id: "desk-room" }).createBinding({
    adapter,
    tracks: [{ track: relay, kind: "audio", commitOnFinalFrame: true }],
    frameSources: [{ kind: "audio", frames: recording, commitOnEnd: true }]
  });
  for (const subscription of binding.mediaSubscriptions) {
    if ("closed" in subscription) subscription.closed.catch(onError); // (4)
  }
  const hangUp = async (reason: string) => {
    binding.stop(); // (5)
    await adapter.bridge.session.close(reason);
  };
  return { binding, relay, hangUp };
}

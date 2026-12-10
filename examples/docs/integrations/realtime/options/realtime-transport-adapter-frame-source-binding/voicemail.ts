// A recording played into the session as a frame source: each chunk is appended, and the end commits a turn.
import type { RealtimeRoomDataChannelAdapter } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

async function* voicemail(chunks: readonly Uint8Array[]) {
  for (const [index, data] of chunks.entries()) {
    yield { data, sequence: index + 1, durationMs: 20, mimeType: "audio/pcm" }; // (1)
  }
}

export function playVoicemail(adapter: RealtimeRoomDataChannelAdapter, chunks: readonly Uint8Array[]) {
  const binding = createOmegaRoomRealtimeProvider({ id: "desk-room" }).createBinding({
    adapter,
    frameSources: [{
      id: "voicemail",
      kind: "audio", // (2)
      frames: voicemail(chunks), // (3)
      peer: { identity: "caller-ana" }, // (4)
      commitOnEnd: true, // (5)
      commitMetadata: { from: "voicemail" }
    }]
  });
  const finished = Promise.all(binding.mediaSubscriptions.map((s) => ("closed" in s ? s.closed : undefined))); // (6)
  return { binding, finished };
}

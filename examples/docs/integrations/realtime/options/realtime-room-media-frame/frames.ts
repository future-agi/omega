// Frames appended by hand, with the adapter's own media methods, then committed as one turn.
import type { RealtimeRoomDataChannelAdapter } from "@omega/core";

export async function sendClip(adapter: RealtimeRoomDataChannelAdapter, pcm: Uint8Array) {
  await adapter.appendMediaFrame({ // (1)
    kind: "audio",
    data: pcm, // (2)
    mimeType: "audio/pcm",
    participantIdentity: "caller-ana",
    participantSid: "PA_ana",
    sequence: 1,
    timestampMs: 1_000,
    durationMs: 20,
    final: false,
    metadata: { gainDb: -3 } // (3)
  });
  await adapter.appendMediaFrame(
    { kind: "video", url: "https://cdn.example.com/clips/42.mp4", mimeType: "video/mp4" }, // (4)
    { source: "frontend", metadata: { camera: "front" } } // (5)
  );
  return adapter.commitMediaTurn({ reason: "clip sent" }); // (6)
}

// Keyless stand-ins for the upgrade pair in this directory: a room SDK object that takes every publish,
// the caller's microphone track, and a second subscription to it that yields one audio frame.
import type { AgentSpec, RealtimeRoomMediaTrackEmitterLike, RealtimeRoomMediaTrackLike } from "@omega/core";

export const deskAgent: AgentSpec = { id: "support-desk", name: "Support desk", instructions: "Answer callers.", model: "no-model-call" };

export function standInRoom() {
  const room = { localParticipant: { publishData: async () => {} }, on: () => room, off: () => room };
  return room;
}

export function callerMicrophone(): RealtimeRoomMediaTrackLike & RealtimeRoomMediaTrackEmitterLike {
  return { kind: "audio", on: () => undefined, off: () => undefined };
}

export async function* microphoneFrames() {
  yield { kind: "audio", data: new TextEncoder().encode("is order 91 here yet"), mimeType: "audio/pcm" };
}

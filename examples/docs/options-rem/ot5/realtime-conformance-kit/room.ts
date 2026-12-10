// Test helper: a room SDK stand-in with the one call the data-channel adapter makes on it. The
// conformance kit never sends commands through the room, so it publishes into a list and listens to
// nothing.
import { decodeRealtimeDataChannelOutgoingMessage, type RealtimeRoomLike } from "@omega/core";

export function quietRoom(): RealtimeRoomLike & { readonly published: string[] } {
  const published: string[] = [];
  return {
    published,
    localParticipant: {
      publishData: (data: Uint8Array) => {
        published.push(decodeRealtimeDataChannelOutgoingMessage(data).kind);
      }
    },
    on: () => undefined,
    off: () => undefined
  };
}

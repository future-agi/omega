// Test helpers: stand-ins for a room SDK. `SdkTrack` is a participant's track that emits frames on
// whatever event names the SDK uses; its `emit` waits for each listener, so a test can await a
// frame's append. `quietRoom` is a room that publishes into a list.
import { decodeRealtimeDataChannelOutgoingMessage, type RealtimeRoomLike } from "@omega/core";

type Listener = (...args: unknown[]) => unknown;

export class SdkTrack {
  private readonly listeners = new Map<string, Set<Listener>>();
  readonly mimeType?: string;
  constructor(readonly id: string, mimeType?: string) {
    if (mimeType !== undefined) this.mimeType = mimeType;
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(listener));
    return this;
  }
  off(event: string, listener: Listener) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
  listenerCount(event: string) {
    return this.listeners.get(event)?.size ?? 0;
  }
  async emit(event: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(event) ?? []) await listener(...args);
  }
}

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

export const bytes = (text: string) => new TextEncoder().encode(text);

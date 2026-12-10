// RealtimeRoomMediaFrameSourceSubscriptionOptions: read frames you already have, such as a
// recording, into the adapter's pending turn, and commit the turn when the source ends.
import type { RealtimeRoomDataChannelAdapter } from "@omega/core";

export function playVoicemail(
  adapter: RealtimeRoomDataChannelAdapter,
  frames: AsyncIterable<unknown>
) {
  const subscription = adapter.subscribeMediaFrameSource({
    frames, // (1)
    kind: "audio", // (2)
    track: { id: "voicemail-7", mimeType: "audio/wav" }, // (3)
    participantIdentity: "caller-ana", // (4)
    source: "user",
    metadata: { from: "voicemail" },
    frameMetadata: { mailbox: "support" },
    commitOnEnd: true, // (5)
    commitMetadata: { reason: "voicemail ended" }
  });
  return subscription.closed; // (6)
}

export async function main() {
  const { createRealtimeRoomDataChannelAdapter } = await import("@omega/core");
  const { quietRoom, bytes } = await import("./sdk.ts");
  const adapter = createRealtimeRoomDataChannelAdapter({
    room: quietRoom(),
    allowedParticipantIdentities: ["caller-ana"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
  });
  async function* recording() {
    yield { data: bytes("hi, it's Ana"), sequence: 1 };
    yield { data: bytes("about my refund"), sequence: 2 };
  }
  await playVoicemail(adapter, recording());
  return adapter;
}

if (process.argv[1] === import.meta.filename) await main();

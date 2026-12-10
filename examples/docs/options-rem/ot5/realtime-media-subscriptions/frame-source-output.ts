// Run frame-source.ts on a three-item recording, one item of it a video frame, and print what the
// session recorded.
import { createRealtimeRoomDataChannelAdapter, type JsonObject } from "@omega/core";
import { playVoicemail } from "./frame-source.ts";
import { bytes, quietRoom } from "./sdk.ts";

async function* recording() {
  yield { data: bytes("hi, it's Ana"), sequence: 1, metadata: { mailbox: "billing" } };
  yield bytes("about my refund");
  yield { kind: "video", url: "https://files.example/screen.webm", sequence: 3 };
}

export async function main() {
  const adapter = createRealtimeRoomDataChannelAdapter({
    room: quietRoom(),
    allowedParticipantIdentities: ["caller-ana"],
    agent: { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" }
  });
  await playVoicemail(adapter, recording());
  const events = await adapter.bridge.session.events();
  for (const event of events.filter((item) => item.kind === "realtime.input.appended")) {
    const part = event.data.part as JsonObject;
    const media = (part.metadata as JsonObject).media as JsonObject;
    console.log(`appended ${part.type}: track ${(media.track as JsonObject).id}, ` +
      `speaker ${(media.participant as JsonObject).identity}, frame ${JSON.stringify(media.metadata)}`);
  }
  const commit = events.find((item) => item.kind === "realtime.turn.committed");
  const metadata = commit?.data.metadata as JsonObject;
  console.log(`committed: ${(commit?.data.inputParts as unknown[]).length} parts, ` +
    `reason "${metadata.reason}", ended ${metadata.ended}`);
  return adapter;
}

if (process.argv[1] === import.meta.filename) await main();

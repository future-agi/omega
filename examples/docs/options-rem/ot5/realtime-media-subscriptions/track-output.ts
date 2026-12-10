// Run track.ts: the SDK stand-in emits two frames, the second final, then prints what the session
// recorded for each append and for the commit.
import type { JsonObject } from "@omega/core";
import { SdkTrack, bytes, quietRoom } from "./sdk.ts";
import { listen } from "./track.ts";

export async function main() {
  const mic = new SdkTrack("mic-1", "audio/pcm");
  const { adapter, subscription } = listen(quietRoom(), mic);
  await mic.emit("frame", { data: bytes("ignored") }); // not the frame event name
  await mic.emit("audio-chunk", { data: bytes("my card"), metadata: { codec: "pcm" } }, { identity: "someone" });
  await mic.emit("audio-chunk", { data: bytes("was charged twice"), final: true });
  const events = await adapter.bridge.session.events();
  for (const event of events.filter((item) => item.kind === "realtime.input.appended")) {
    const media = (event.data.metadata as JsonObject).media as JsonObject;
    const who = (media.participant as JsonObject).identity;
    console.log(`appended: source ${event.data.source}, lane ${(event.data.metadata as JsonObject).lane}, ` +
      `speaker ${who}, frame ${JSON.stringify(media.metadata)}, final ${media.final}`);
  }
  const commit = events.find((item) => item.kind === "realtime.turn.committed");
  const metadata = commit?.data.metadata as JsonObject | undefined;
  console.log(`committed: ${(commit?.data.inputParts as unknown[]).length} parts, reason "${metadata?.reason}", ` +
    `track ${(metadata?.mediaTrack as JsonObject).id}, speaker ${(metadata?.participant as JsonObject).identity}`);
  subscription.stop();
  console.log(`after stop: ${mic.listenerCount("audio-chunk")} listeners`);
  return { adapter, subscription, mic };
}

if (process.argv[1] === import.meta.filename) await main();

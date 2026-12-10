// Loads a video's transcript through a stand-in fetch and transcribes a recording through a stand-in speech provider:
// no network and no audio file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { loadRecording, loadVideo, main } from "./transcript-loaders.ts";

const VIDEO = "dQw4w9WgXcQ";
const TRACK = "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ\\u0026lang=en";
const PAGE = `<html><script>var data = {"captionTracks":[{"baseUrl":"${TRACK}","name":{"simpleText":"English"},"languageCode":"en"}],`
  + `"videoDetails":{"videoId":"${VIDEO}","title":"Weekly planning","lengthSeconds":"130","author":"Kestrel Logistics"}};</script></html>`;
const CAPTIONS = JSON.stringify({
  events: [
    { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: "Welcome to the weekly planning call." }] },
    { tStartMs: 65_000, dDurationMs: 5000, segs: [{ utf8: "Parcels ship on Monday." }] }
  ]
});

const fetch = async (url: string) => new Response(url.startsWith("https://www.youtube.com/watch") ? PAGE : CAPTIONS, { status: 200 });

const speech = {
  id: "stand-in-speech",
  supports: ["audio", "text"] as const,
  async transcribe() {
    return {
      text: "Standup notes. Deploy is green.",
      raw: { segments: [{ start: 0, end: 3, text: "Standup notes." }, { start: 3, end: 6, text: "Deploy is green." }] }
    };
  },
  async synthesize() { throw new Error("not used"); }
};

const bytes = new Uint8Array([1, 2, 3, 4]);

if (process.argv.includes("--example")) {
  await main(VIDEO, speech, bytes, fetch);
} else {
  test("a video loads as one document per minute with its start time in the source", async () => {
    const docs = await loadVideo(`https://youtu.be/${VIDEO}`, fetch);
    assert.deepEqual(docs.map((doc) => doc.pageContent), ["[0:00] Welcome to the weekly planning call.", "[1:05] Parcels ship on Monday."]);
    assert.equal(docs[1]!.metadata.source, `https://www.youtube.com/watch?v=${VIDEO}&t=65s`);
    assert.equal(docs[0]!.metadata.title, "Weekly planning");
  });

  test("a recording keeps the provider's segment timestamps", async () => {
    const [doc] = await loadRecording(bytes, speech);
    assert.equal(doc!.pageContent, "[0:00] Standup notes.\n[0:03] Deploy is green.");
    assert.deepEqual(doc!.metadata, { source: "standup", speechProviderId: "stand-in-speech", language: "en", hasTimestamps: true });
  });

  test("check that it works: the command prints one line per document", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
    const output = execFileSync(process.execPath, [
      "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
      "examples/docs/how-to/retrieval/transcript-loaders.test.ts", "--example"
    ], { encoding: "utf8", env });
    assert.equal(output, [
      `https://www.youtube.com/watch?v=${VIDEO}&t=0s: [0:00] Welcome to the weekly planning call.`,
      `https://www.youtube.com/watch?v=${VIDEO}&t=65s: [1:05] Parcels ship on Monday.`,
      "standup: [0:00] Standup notes.",
      ""
    ].join("\n"));
  });
}

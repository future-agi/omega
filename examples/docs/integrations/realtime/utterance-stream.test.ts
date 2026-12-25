import assert from "node:assert/strict";
import { test } from "node:test";
import { QUESTION_WITH_PAUSE, micFrames, micStream } from "./mic-frames.ts";
import { withSpeechApi } from "./speech-fake.ts";
import { main } from "./utterance-stream.ts";
import { main as printed } from "./utterance-stream-output.ts";

test("a stream of 20 ms frames with one pause is two transcription requests, one WAV file each, and none for the trailing silence", async () => {
  const { result, calls } = await withSpeechApi(() => main(micStream(QUESTION_WITH_PAUSE)));
  assert.equal(micFrames(QUESTION_WITH_PAUSE).length, 185);
  assert.equal(result.length, 2);
  assert.deepEqual(calls.map((call) => call.api), ["transcriptions", "transcriptions"]);
  for (const call of calls) assert.equal(call.fields.file, "<audio/wav utterance.wav>");
});

test("the page's output block is what the output command prints", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await printed();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "185 frames of 20 ms in, 2 utterances out",
    'audio API transcriptions {"file":"<audio/wav utterance.wav>","languages[]":"en"}',
    'audio API transcriptions {"file":"<audio/wav utterance.wav>","languages[]":"en"}'
  ]);
});

// speechProvider: the audio part reaches the transcription endpoint once, and the chat model is
// sent the transcript as text instead of the audio.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as example } from "./speech-provider.ts";
import { TRANSCRIPT, main as noKey, withTranscription } from "./speech-provider-no-key.ts";

test("the model is sent the transcript, not the audio", async (t) => {
  t.mock.method(console, "log", () => {});
  const { transcriptions, requests } = await withTranscription(example);
  assert.equal(transcriptions, 1);
  assert.deepEqual(requests[0]!.view.messages.map((m) => [m.role, m.text]), [["user", TRANSCRIPT]]);
  assert.doesNotMatch(JSON.stringify(requests[0]!.body), /input_audio|audio\/wav/);
});

test("the no-key runner prints the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["answer: Order 42 ships today."]);
});

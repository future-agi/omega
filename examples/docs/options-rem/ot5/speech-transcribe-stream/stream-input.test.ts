// filename, mimeType, model, language and prompt reach every chunk's request; audioStream wins over
// audio; one of the two is required; the signal stops the chunks; and a streaming transcription
// session replaces any signal in its transcribe options with its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaOpenAISpeechProvider,
  createOmegaStreamingTranscriptionSession
} from "@omega/core";
import { said, stream, withAudioApi } from "./audio-api.ts";
import { main } from "./stream-input.ts";
import { main as output } from "./stream-input-output.ts";

const buffered = () => createOmegaBufferedStreamingSpeechProvider(
  createOmegaOpenAISpeechProvider({ baseUrl: "https://api.openai.com/v1" }));

async function drain(events: AsyncIterable<{ kind: string }>) {
  const kinds: string[] = [];
  for await (const event of events) kinds.push(event.kind);
  return kinds;
}

test("each field reaches every chunk's request", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "request: file audio/wav call.wav; model whisper-1; language en; prompt \"Names: Ana Ruiz, Omega\"",
    "request: file audio/wav call.wav; model whisper-1; language en; prompt \"Names: Ana Ruiz, Omega\"",
    "heard: this is Ana Ruiz | about my refund | = this is Ana Ruiz about my refund"
  ]);
});

test("defaults, audio against audioStream, and neither", async () => {
  const { requests } = await withAudioApi(() => drain(buffered().transcribeStream!({ audio: said("hello") })));
  assert.deepEqual(requests, [{ fields: { model: "gpt-transcribe" }, file: "audio/wav audio.wav" }],
    "one request for whole audio; the provider's defaults fill the rest");
  const both = await withAudioApi(() => drain(buffered().transcribeStream!({
    audio: said("ignored"),
    audioStream: stream("one", "two")
  })));
  assert.equal(both.requests.length, 2, "audioStream wins; audio is not sent");
  await assert.rejects(drain(buffered().transcribeStream!({})), /requires audio or audioStream/);
});

test("the signal stops the stream before the next chunk", async () => {
  const hangUp = new AbortController();
  async function* call() {
    yield said("goodbye");
    hangUp.abort();
    yield said("never sent");
  }
  const { requests } = await withAudioApi(async () => {
    await assert.rejects(main(call(), hangUp.signal));
    return undefined;
  });
  assert.equal(requests.length, 1);
});

test("a session replaces the signal in its transcribe options", async () => {
  const stale = new AbortController();
  stale.abort();
  const { result } = await withAudioApi(async () => {
    const session = createOmegaStreamingTranscriptionSession({
      speech: buffered(),
      audioStream: stream("still", "heard"),
      transcribe: { language: "en", signal: stale.signal }
    });
    return (await session.result()).text;
  });
  assert.equal(result, "still heard");
});

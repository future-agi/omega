// The speaches example two ways. Keyless (CI): against the stand-in audio API of speech-fake.ts,
// checking the requests the provider sends. Live: against a real speaches server, when one answers
// at OMEGA_TEST_SPEECH_BASE_URL (default http://127.0.0.1:58000/v1). Start it and load the models:
//   docker run -d --name omega-speaches -m 2g -p 127.0.0.1:58000:8000 ghcr.io/speaches-ai/speaches:0.9.0-rc.3-cpu
//   curl -X POST http://127.0.0.1:58000/v1/models/Systran/faster-whisper-tiny.en
//   curl -X POST http://127.0.0.1:58000/v1/models/speaches-ai/piper-en_US-amy-low
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/realtime/speaches/local-speech.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { withSpeechApi } from "../speech-fake.ts";
import { main } from "./local-speech.ts";

const BASE_URL = process.env.OMEGA_TEST_SPEECH_BASE_URL ?? "http://127.0.0.1:58000/v1";

async function speachesAnswers(): Promise<boolean> {
  try {
    return (await fetch(`${BASE_URL}/models`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

test("keyless: the provider asks the server for the Piper voice as WAV, then for faster-whisper", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, calls } = await withSpeechApi(() => main("http://speaches.test/v1"));
  assert.deepEqual(calls.map((call) => [call.api, call.url]), [
    ["speech", "http://speaches.test/v1/audio/speech"],
    ["transcriptions", "http://speaches.test/v1/audio/transcriptions"]
  ]);
  assert.deepEqual(calls[0]!.fields, {
    model: "speaches-ai/piper-en_US-amy-low",
    input: "Where is my order? It was due on Monday.",
    voice: "amy",
    response_format: "wav"
  });
  assert.equal(calls[0]!.authorization, undefined, "no key is sent to a local server");
  assert.deepEqual(calls[1]!.fields, { file: "<audio/wav question.wav>", model: "Systran/faster-whisper-tiny.en" });
  assert.equal(result.heard.text, "Where is my order? It was due on Monday.");
});

test("live: a real speaches server speaks the sentence and transcribes it back", { skip: !(await speachesAnswers()) && "no speaches server answers" }, async (t) => {
  const log = t.mock.method(console, "log");
  const { spoken, heard } = await main(BASE_URL);
  assert.equal(new TextDecoder().decode(spoken.audio.slice(0, 4)), "RIFF");
  assert.ok(spoken.audio.byteLength > 10_000);
  const words = heard.text.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/);
  for (const word of ["where", "order", "monday"]) assert.ok(words.includes(word), `heard "${heard.text}"`);
  assert.equal(log.mock.calls.length, 2);
});

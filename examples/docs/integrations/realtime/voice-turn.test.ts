// The real OpenAI speech provider code against a stand-in for the audio API (speech-fake.ts), and the
// agent's model call against a recorded OpenAI reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { recordUtterance, withSpeechApi } from "./speech-fake.ts";
import { main as output, QUESTION, RECORDED } from "./voice-turn-output.ts";
import { main } from "./voice-turn.ts";

test("the caller's words reach the agent, and its answer comes back as audio", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, calls } = await output();
  assert.equal(result.transcript, QUESTION);
  assert.equal(result.responseText, "The Mission branch closes at 6 pm today.");
  assert.equal(result.audioContentType, "audio/wav");
  assert.equal(result.latencyDecision, undefined, "no latencySlo, no verdict");
  assert.deepEqual(calls.map((c) => [c.api, c.fields]), [
    ["transcriptions", { file: "<audio/wav audio.wav>", model: "gpt-transcribe", "languages[]": "en" }],
    ["speech", { model: "gpt-4o-mini-tts", input: "The Mission branch closes at 6 pm today.", voice: "alloy", response_format: "wav" }]
  ]);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    `heard: ${QUESTION}`,
    "said: The Mission branch closes at 6 pm today. (40 bytes of audio/wav)",
    'audio API transcriptions {"file":"<audio/wav audio.wav>","languages[]":"en"}',
    'audio API speech {"input":"The Mission branch closes at 6 pm today.","voice":"alloy","response_format":"wav"}'
  ]);
});

test("the key from OPENAI_API_KEY goes to the audio API as a bearer token", async (t) => {
  t.mock.method(console, "log", () => {});
  t.after(() => { delete process.env.OPENAI_API_KEY; });
  process.env.OPENAI_API_KEY = "placeholder-key";
  const { result } = await withReplay({ exchanges: RECORDED }, () => withSpeechApi(() => main(recordUtterance(QUESTION))));
  assert.deepEqual(result.calls.map((c) => c.authorization), ["Bearer <redacted>", "Bearer <redacted>"]);
});

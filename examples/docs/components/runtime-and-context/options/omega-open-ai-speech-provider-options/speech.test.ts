// OmegaOpenAISpeechProviderOptions and the inputs of transcribe and synthesize: the base URL (a
// trailing slash is dropped), the bearer key, the default models and voice, the extra headers, the
// injected fetch, and each input field in the request. Without options: whisper-1,
// gpt-4o-mini-tts, the voice alloy and mp3. `id` names the provider in its errors, and an aborted
// signal stops a call before any request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaOpenAISpeechProvider } from "@omega/core";
import { main } from "./speech.ts";

test("options and inputs land on the requests", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "transcript: Where is order 42?",
    "audio:      4 bytes, audio/wav",
    'https://speech.example.com/v1/audio/transcriptions Bearer demo-key support {"file":"<audio/wav call.wav>","model":"whisper-large-v3","language":"en","prompt":"Order numbers are digits."}',
    'https://speech.example.com/v1/audio/speech Bearer demo-key support {"model":"tts-1","input":"Order 42 ships today.","voice":"nova","response_format":"wav","speed":1.1}',
    'https://speech.example.com/v1/audio/speech Bearer demo-key support {"model":"tts-1-hd","input":"Goodbye.","voice":"alloy","response_format":"mp3"}'
  ]);
});

test("the defaults, the id in errors, and an aborted signal", async () => {
  const seen: Array<{ url: string; body: unknown; auth: string | undefined }> = [];
  const speech = createOmegaOpenAISpeechProvider({
    baseUrl: "https://speech.example.com/v1",
    fetch: async (url, init) => {
      seen.push({ url: String(url), body: init?.body, auth: (init?.headers as Record<string, string>).authorization });
      return String(url).endsWith("/speech") ? new Response(new Uint8Array([1])) : new Response("overloaded", { status: 503 });
    }
  });
  assert.equal(speech.id, "openai-speech");
  const spoken = await speech.synthesize({ text: "Hi" });
  assert.equal(spoken.format, "mp3");
  assert.deepEqual(JSON.parse(String(seen[0]!.body)), { model: "gpt-4o-mini-tts", input: "Hi", voice: "alloy", response_format: "mp3" });
  assert.equal(seen[0]!.auth, undefined, "no apiKey: no Authorization header");
  await assert.rejects(speech.transcribe({ audio: new Uint8Array([1]) }), /^Error: Speech provider openai-speech transcribe failed: 503 overloaded$/);
  const form = seen[1]!.body as FormData;
  assert.equal(form.get("model"), "whisper-1");
  assert.equal((form.get("file") as File).name, "audio.wav");
  const before = seen.length;
  await assert.rejects(speech.synthesize({ text: "Hi", signal: AbortSignal.abort() }));
  assert.equal(seen.length, before, "an aborted signal sends nothing");
});

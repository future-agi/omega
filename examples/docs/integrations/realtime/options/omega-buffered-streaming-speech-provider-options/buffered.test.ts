import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaBufferedStreamingSpeechProvider, type OmegaSpeechProvider } from "@omega/core";
import { recordUtterance, withSpeechApi } from "../../speech-fake.ts";
import { main } from "./buffered.ts";

test("each chunk is one transcription request; texts join with the separator; empty ones are skipped", async () => {
  const chunks = [recordUtterance("book"), recordUtterance("   "), recordUtterance("a table")];
  const { result, calls } = await withSpeechApi(() => main(chunks));
  assert.equal(result.id, "chunked-openai");
  assert.equal(calls.length, 3);
  assert.deepEqual(result.transcripts, ["book", "book / a table", "final: book / a table"]);
});

test("the defaults: id <provider>-buffered-stream, a space between texts", async () => {
  const inner: OmegaSpeechProvider = {
    id: "inner", supports: ["audio", "text"],
    transcribe: async ({ audio }) => ({ text: new TextDecoder().decode(audio as Uint8Array) }),
    synthesize: async () => ({ audio: new Uint8Array(), format: "wav", contentType: "audio/wav" })
  };
  const buffered = createOmegaBufferedStreamingSpeechProvider(inner);
  async function* two() { yield recordUtterance("a"); yield recordUtterance("b"); }
  const events = [];
  for await (const event of buffered.transcribeStream!({ audioStream: two() })) events.push(event);
  assert.equal(buffered.id, "inner-buffered-stream");
  assert.deepEqual(events.at(-1), { kind: "speech.transcription.completed", result: { text: "a b" } });
});

test("minChunkBytes joins raw PCM frames into fewer, longer requests", async () => {
  const sizes: number[] = [];
  const inner: OmegaSpeechProvider = {
    id: "inner", supports: ["audio", "text"],
    transcribe: async ({ audio }) => { sizes.push((audio as Uint8Array).byteLength); return { text: `part${sizes.length}` }; },
    synthesize: async () => ({ audio: new Uint8Array(), format: "wav", contentType: "audio/wav" })
  };
  // Fifty 20 ms frames of 16 kHz 16-bit mono PCM (640 bytes each); 400 ms per request.
  const buffered = createOmegaBufferedStreamingSpeechProvider(inner, { minChunkBytes: 12_800 });
  async function* frames() { for (let i = 0; i < 50; i += 1) yield new Uint8Array(640); }
  const events = [];
  for await (const event of buffered.transcribeStream!({ audioStream: frames(), mimeType: "audio/pcm" })) events.push(event);
  assert.deepEqual(sizes, [12_800, 12_800, 6_400]);
  assert.deepEqual(events.at(-1), { kind: "speech.transcription.completed", result: { text: "part1 part2 part3" } });
});

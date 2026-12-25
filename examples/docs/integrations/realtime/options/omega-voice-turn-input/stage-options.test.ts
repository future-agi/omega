import assert from "node:assert/strict";
import { test } from "node:test";
import { recordUtterance, withSpeechApi } from "../../speech-fake.ts";
import { main } from "./stage-options.ts";

test("transcribe and synthesize reach the provider's two requests; the turn adds audio and text", async () => {
  const { result, calls } = await withSpeechApi(() => main(recordUtterance("olá")));
  assert.deepEqual(calls[0]!.fields, {
    file: "<audio/ogg caller.ogg>", model: "gpt-transcribe", "languages[]": "pt", prompt: "Branch names: Mission, Soma."
  });
  assert.deepEqual(calls[1]!.fields, {
    model: "gpt-4o-mini-tts", input: "Recebido: olá", voice: "nova", response_format: "opus", speed: 1.1
  });
  assert.equal(result.audioFormat, "opus");
});

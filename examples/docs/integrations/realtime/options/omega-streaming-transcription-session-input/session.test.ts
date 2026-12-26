import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaStreamingTranscriptionSession } from "@omega/core";
import { recordUtterance, withSpeechApi } from "../../speech-fake.ts";
import { main } from "./session.ts";

async function* said(...parts: string[]) { for (const part of parts) yield recordUtterance(part); }

test("the snapshot follows the stream to completed, and transcribe options reach each request", async () => {
  const { result, calls } = await withSpeechApi(() => main(said("hello", "branch")));
  assert.deepEqual(result.snapshots.map((s) => [s.status, s.transcript, s.deltaCount]), [
    ["streaming", "hello", 1], ["streaming", "hello branch", 2], ["completed", "hello branch", 2]
  ]);
  assert.equal(result.final.completed, true);
  assert.ok(calls.every((c) => c.fields["languages[]"] === "en"));
});

test("an abort through signal ends the session as aborted, before the next chunk is sent", async () => {
  const { result, calls } = await withSpeechApi(() => main(said("goodbye", "never heard")));
  assert.equal(result.final.status, "aborted");
  assert.equal(result.final.transcript, "goodbye");
  assert.equal(result.final.completed, false);
  assert.equal(calls.length, 1);
});

test("a provider without transcribeStream fails the session at once", async () => {
  const session = createOmegaStreamingTranscriptionSession({
    speech: { id: "plain", supports: ["audio", "text"], transcribe: async () => ({ text: "" }), synthesize: async () => ({ audio: new Uint8Array(), format: "wav", contentType: "audio/wav" }) },
    audio: recordUtterance("hi")
  });
  await assert.rejects(async () => { for await (const _ of session.events()) { /* nothing */ } }, /does not support streaming transcription/);
  assert.equal(session.snapshot().status, "failed");
});

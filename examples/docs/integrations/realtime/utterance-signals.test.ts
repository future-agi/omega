import assert from "node:assert/strict";
import { test } from "node:test";
import type { OmegaSpeechProvider } from "@omega/core";
import { micFrames } from "./mic-frames.ts";
import { main } from "./utterance-signals.ts";
import { CALLER, main as printed } from "./utterance-signals-output.ts";

test("a caller's 20 ms frames reach the live conversation as one transcribed utterance, and the silence after it as nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  let calls = 0;
  const speech: OmegaSpeechProvider = {
    id: "counting",
    supports: ["audio", "text"],
    transcribe: async () => { calls += 1; return { text: "When do you open on Sundays?" }; },
    synthesize: async () => ({ audio: new Uint8Array(), format: "wav", contentType: "audio/wav" })
  };
  const { heard, events } = await main(speech, micFrames(CALLER));
  assert.equal(calls, 1);
  assert.deepEqual(heard, ["We open at nine. (You asked: When do you open on Sundays?)"]);
  assert.ok(events.some((event) => event.type === "turn_committed"));
});

test("the page's output block is what the output command prints", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { frames, transcriptions } = await printed();
  assert.equal(frames, 135);
  assert.equal(transcriptions, 1);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "utterance (silence, 1580 ms): When do you open on Sundays?",
    "phone heard: We open at nine. (You asked: When do you open on Sundays?)",
    "135 frames of 20 ms, 1 transcription"
  ]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./decisions.ts";

test("each mode commits on its own evidence, and interruption can be turned off", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "vad: speech, then 500 ms silence commit_turn (speech_then_silence)",
    "vad: a 100 ms blip               nothing",
    "vad: talking for 31 s            commit_turn (max_turn_age)",
    "vad: quieter speech threshold    nothing",
    "vad: commit on final transcript  append_transcript (final_transcript), commit_turn (final_transcript)",
    "stt: a final transcript          append_transcript (final_transcript), commit_turn (final_transcript)",
    "stt: appendTranscript off        nothing",
    "manual: transcript, then commit  append_transcript (final_transcript), commit_turn (manual_signal)",
    "speech during a response         interrupt_response (speaker_started_during_response)",
    "same, interruption off           nothing"
  ]);
});

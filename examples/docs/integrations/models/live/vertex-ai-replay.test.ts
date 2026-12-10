// The Vertex AI live recording, replayed with no key and no network: the smoke passes on the bytes
// Vertex AI really sent, and the page's output block prints them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as output } from "./vertex-ai-live-output.ts";
import { assertSmoke, loadRecording, replayFetch } from "./smoke.ts";

test("vertex recording: two streamed calls, add(27, 15), then the answer in the schema", async () => {
  const lines = await output();
  assert.match(lines[0]!, /^recorded: \d{4}-\d{2}-\d{2}, vertex:gemini-3\.5-flash$/);
  assert.ok(lines.includes("tool call: add {\"a\":27,\"b\":15}"));
  assert.ok(lines.some((line) => /^value: .*"sum":42/.test(line)));
  assert.equal(lines.filter((line) => line.startsWith("request ")).length, 2);
  assert.ok(lines.every((line) => !/projects\/(?!<project>)/.test(line)), "the project id stays hidden");
});

test("vertex recording: the replay refuses a request it lacks, and the checks name each failure", async () => {
  const recording = loadRecording(new URL("./fixtures/vertex-ai.json", import.meta.url));
  const replay = replayFetch(recording);
  await assert.rejects(replay.fetch("https://example.invalid/v1/chat", { method: "POST" }), /replay: expected POST https:\/\/aiplatform/);
  assert.deepEqual(assertSmoke({ value: { sum: 41, sentence: "" }, toolCalls: [], usage: undefined }), [
    "the model did not call add with 27 and 15 (calls: [])",
    "the answer's sum is 41, not 42",
    "the answer has no sentence"
  ]);
});

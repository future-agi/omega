// The Groq live recording on the built-in default (openai/gpt-oss-120b), replayed with no key and no network.
// After the add tool's result, the model answered the turn that wants JSON by calling a pseudo-tool `json` it was
// never offered, and Groq sent `tool_use_failed` inside the stream. The recording keeps that exchange, so this
// test fails if the groq: route stops recovering it (one re-send with tool_choice none).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { assertSmoke, describeRecording, loadRecording, replayFetch, runSmoke } from "./smoke.ts";

test("groq recording: add(27, 15), a tool_use_failed mid-stream, then the answer from a tool_choice none re-send", async () => {
  const recording = loadRecording(new URL("./fixtures/groq.json", import.meta.url));
  assert.equal(recording.model, "groq:openai/gpt-oss-120b");
  const [, second, third] = recording.exchanges;
  assert.match(second!.reply, /"code":"tool_use_failed"/);
  assert.match(second!.reply, /attempted to call tool 'json' which was not in request\.tools/);
  assert.equal(third!.body.tool_choice, "none");
  const replay = replayFetch(recording);
  const result = await runSmoke(createProviderFromModel(recording.model, { apiKey: "replayed", fetch: replay.fetch }));
  assert.deepEqual(assertSmoke(result), []);
  assert.equal(replay.used(), recording.exchanges.length);
  assert.equal(describeRecording(recording, result).filter((line) => line.startsWith("request ")).length, 3);
});

// Keyless test for cookbook 66. Run: node --test examples/cookbook/66-voice-turn/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "node:test";
import { InMemoryTraceSink } from "@omega/core";
import {
  branchHours,
  createFakeSpeech,
  createSimulatedClock,
  recordUtterance,
  runVoiceTurn,
  speakerHears,
  streamVoiceTurn,
  summarizeStages
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

// Spy on the tool body so the tests can prove the agent really ran it with the model's arguments.
let toolInputs;
const originalExecute = branchHours.execute;
beforeEach(() => {
  toolInputs = [];
  branchHours.execute = (input, context) => {
    toolInputs.push(input);
    return originalExecute(input, context);
  };
});
afterEach(() => {
  branchHours.execute = originalExecute;
});

test("speech in, tool-calling agent, speech out: each stage gets the previous stage's output", async () => {
  const { turn, agentRun, speech, model } = await runVoiceTurn();

  // STT got the caller's audio and the transcribe options; the transcript is what was said.
  assert.equal(speech.calls.transcribe.length, 1);
  assert.deepEqual(speech.calls.transcribe[0], {
    bytes: recordUtterance("what time does the mission branch close today").byteLength,
    mimeType: "audio/wav",
    language: "en",
    text: "what time does the mission branch close today"
  });
  assert.equal(turn.transcript, "what time does the mission branch close today");

  // The agent was given the transcript as the user's message, and ran the tool with the model's arguments.
  assert.equal(model.calls, 2);
  const firstUserMessage = model.requests[0].messages.find((message) => message.role === "user");
  assert.equal(firstUserMessage.content, "what time does the mission branch close today");
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name), ["branch_hours"]);
  assert.deepEqual(toolInputs.map(({ callId, ...args }) => args), [{ branch: "mission" }]);
  assert.deepEqual(agentRun.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["branch_hours", true, { branch: "mission", opens: "09:00", closes: "18:00" }]
  ]);

  // TTS spoke the agent's answer, with the synthesize options; the audio decodes back to that answer.
  assert.equal(turn.responseText, "The mission branch is open until 18:00 today.");
  assert.deepEqual(speech.calls.synthesize, [{ text: turn.responseText, voice: "calm", format: "wav" }]);
  assert.equal(speakerHears(turn.responseAudio), turn.responseText);
  assert.equal(turn.audioFormat, "wav");
  assert.equal(turn.audioContentType, "audio/wav");
});

test("the latency governor times each stage on the injected clock and says PASS, DEGRADE or BREACH", async () => {
  const pass = (await runVoiceTurn()).turn.latencyDecision;
  assert.equal(pass.kind, "PASS");
  assert.deepEqual(pass.samples, [
    { stage: "stt", elapsedMs: 180 },
    { stage: "llm", elapsedMs: 650 },
    { stage: "tts", elapsedMs: 240 }
  ]);
  assert.equal(pass.totalMs, 1070);
  assert.equal(pass.recommendedModel, undefined);

  // One stage over its cap, the whole turn still inside 1500 ms: DEGRADE, naming the stage and the model to switch to.
  const traceSink = new InMemoryTraceSink();
  const degrade = (await runVoiceTurn({ llmMs: 950, traceSink })).turn.latencyDecision;
  assert.equal(degrade.kind, "DEGRADE");
  assert.equal(degrade.offendingStage, "llm");
  assert.equal(degrade.offendingStageMs, 950);
  assert.equal(degrade.offendingStageBudgetMs, 800);
  assert.equal(degrade.recommendedModel, "a-faster-model");
  assert.deepEqual(traceSink.events.filter((event) => event.kind === "voice.latency.governed").map((event) => [event.kind, event.data.kind, event.data.offendingStage]), [
    ["voice.latency.governed", "DEGRADE", "llm"]
  ]);

  // The whole turn over budget: BREACH wins over DEGRADE.
  const clock = createSimulatedClock();
  const breach = (await runVoiceTurn({ clock, speech: createFakeSpeech({ clock, ttsMs: 700 }), llmMs: 950 })).turn.latencyDecision;
  assert.equal(breach.kind, "BREACH");
  assert.equal(breach.totalMs, 180 + 950 + 700);
  assert.equal(breach.offendingStage, "llm");
});

test("an aborted turn stops at the next stage boundary and never speaks", async () => {
  // Already aborted: nothing runs at all.
  const hungUp = new AbortController();
  hungUp.abort(new Error("caller hung up"));
  const before = createFakeSpeech();
  await assert.rejects(runVoiceTurn({ speech: before, signal: hungUp.signal }), /caller hung up/);
  assert.equal(before.calls.transcribe.length, 0);

  // Aborted while the transcript is being produced (a barge-in): the agent never answers and TTS never runs.
  const bargeIn = new AbortController();
  const speech = createFakeSpeech();
  const transcribe = speech.transcribe;
  speech.transcribe = async (input) => {
    const result = await transcribe(input);
    bargeIn.abort(new Error("barge-in"));
    return result;
  };
  await assert.rejects(runVoiceTurn({ speech, signal: bargeIn.signal }), /barge-in/);
  assert.equal(speech.calls.transcribe.length, 1);
  assert.equal(speech.calls.synthesize.length, 0);
  assert.deepEqual(toolInputs, []);
});

test("streamOmegaVoiceTurn reports every stage in order and forwards the model's text deltas", async () => {
  const { events, speech, model } = await streamVoiceTurn();
  assert.equal(
    summarizeStages(events),
    "turn.started > transcription.started > transcription.completed > response.started > response.delta x7 > " +
      "response.completed > synthesis.started > synthesis.completed > turn.completed"
  );
  assert.equal(model.calls, 2);
  assert.deepEqual(toolInputs.map(({ callId, ...args }) => args), [{ branch: "soma" }]);
  const deltas = events.filter((event) => event.kind === "voice.response.delta").map((event) => event.textDelta).join("");
  assert.equal(deltas, "The soma branch opens at 10:00 today.");
  const done = events.at(-1);
  assert.equal(done.kind, "voice.turn.completed");
  assert.equal(done.result.transcript, "when does the soma branch open");
  assert.equal(speakerHears(done.result.responseAudio), "The soma branch opens at 10:00 today.");
  assert.equal(speech.calls.synthesize.length, 1);
  // This stream passes no latencySlo, so the turn times nothing and its result has no latency decision.
  assert.equal(done.result.latencyDecision, undefined);
});

test("node examples/cookbook/66-voice-turn/index.mjs prints the turn, the tool call and both latency decisions", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^heard: "what time does the mission branch close today"$/m);
  assert.match(run.stdout, /^tool branch_hours ok=true -> \{"branch":"mission","opens":"09:00","closes":"18:00"\}$/m);
  assert.match(run.stdout, /^said: "The mission branch is open until 18:00 today\." \(45 bytes of audio\/wav\)$/m);
  assert.match(run.stdout, /^latency: PASS, 1070 ms of 1500 ms \(stt 180, llm 650, tts 240\)$/m);
  assert.match(run.stdout, /^slow model turn: DEGRADE, llm took 950 ms \(cap 800\); switch to a-faster-model$/m);
  assert.match(run.stdout, /^streamed turn: turn\.started > .* > turn\.completed$/m);
});

test("the agent run joins the voice.latency.governed event's trace through the ids run receives", async () => {
  const { traceSink } = await runVoiceTurn();
  const governed = traceSink.events.filter((event) => event.kind === "voice.latency.governed");
  assert.equal(governed.length, 1);
  assert.match(governed[0].traceId, /^voice-turn/);
  const started = traceSink.events.filter((event) => event.kind === "run.started");
  assert.equal(started.length, 1);
  assert.equal(started[0].traceId, governed[0].traceId);
  // Only the trace id joins: the runtime picks its own run id, so the event's run id is just a label.
  assert.notEqual(started[0].runId, governed[0].runId);
});

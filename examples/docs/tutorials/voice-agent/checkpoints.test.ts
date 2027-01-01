// The voice agent tutorial's tests: one test per step, each asserting what that step adds, plus the
// exact lines each Checkpoint block on the page shows.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@future-agi/omega-core/testing";
import { main as step4 } from "./barge-in.ts";
import { answer, branchLine, main as step1 } from "./branch-desk.ts";
import {
  MISSION,
  MISSION_ANSWER,
  SOMA,
  SOMA_ANSWER,
  SOMA_STREAMED_ANSWER,
  STEPS,
  hoursExchanges,
  main as checkpoint
} from "./checkpoint.ts";
import {
  FakeMicTrack,
  FakeRoom,
  FakeSpeaker,
  recordUtterance,
  simulatedClock,
  withAudioApi,
  withVertexKey
} from "./fakes.ts";
import { BUDGET, createCallLine, main as step3 } from "./latency.ts";
import { joinRoom, main as step6 } from "./room.ts";
import { main as step5, streamCall } from "./stream.ts";
import { providerFromModel } from "./model.ts";
import { createSpeech, fromCommandLine, main as step2, takeCall } from "./voice-turn.ts";

const printed = (t: TestContext) => t.mock.method(console, "log", () => {});
const lines = (log: ReturnType<typeof printed>) => log.mock.calls.map((call) => call.arguments.join(" "));

test("step 1: the agent answers a typed question from its tool, in two model calls", async (t) => {
  const log = printed(t);
  const question = "What time does the Mission branch close today?";
  const { result, requests } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "mission", question, MISSION_ANSWER) },
    () => step1(question)
  );
  assert.equal(result.content, MISSION_ANSWER);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["branch_hours", true]]);
  assert.equal(requests.length, 2, "maxTurns: 1 is one turn with tools, then the answer");
  assert.equal(requests[0]!.view.system.includes("read aloud"), true);
  assert.deepEqual(requests[0]!.view.tools, ["branch_hours"]);
  assert.equal(requests[1]!.body.tool_choice, "none", "the answer turn is asked for text, not tools");
  assert.deepEqual(lines(log), [
    'tool branch_hours -> {"branch":"mission","opens":"09:00","closes":"18:00"}',
    `answer: ${MISSION_ANSWER}`
  ]);
});

test("step 2: the caller's words reach the agent, and its answer comes back as audio", async (t) => {
  const log = printed(t);
  t.after(() => { delete process.env.OPENAI_API_KEY; });
  process.env.OPENAI_API_KEY = "placeholder-key";
  const { result } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER) },
    () => withAudioApi(() => step2(recordUtterance(MISSION)))
  );
  const { result: turn, calls } = result;
  assert.equal(turn.transcript, MISSION);
  assert.equal(turn.responseText, MISSION_ANSWER);
  assert.equal(new TextDecoder().decode(turn.responseAudio), MISSION_ANSWER);
  assert.equal(turn.latencyDecision, undefined);
  assert.deepEqual(calls.map((call) => [call.api, call.fields, call.authorization]), [
    ["transcriptions", { file: "<audio/wav audio.wav>", model: "gpt-transcribe", "languages[]": "en" }, "Bearer <redacted>"],
    ["speech", { model: "gpt-4o-mini-tts", input: MISSION_ANSWER, voice: "alloy", response_format: "wav" }, "Bearer <redacted>"]
  ]);
  assert.deepEqual(lines(log), [`heard: ${MISSION}`, `said: ${MISSION_ANSWER} (41 bytes of audio/wav)`]);
});

test("step 2: with no key, the audio requests carry no credential and the vendor refuses them", async () => {
  delete process.env.OPENAI_API_KEY;
  const { result } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER) },
    () => withAudioApi(() => takeCall(recordUtterance(MISSION), createSpeech()))
  );
  assert.deepEqual(result.calls.map((call) => call.authorization), [undefined, undefined]);
});

test("step 3: a slow model turn is DEGRADE, and the next turn runs on the recommended model", async (t) => {
  printed(t);
  const clock = simulatedClock();
  const exchanges = [
    ...hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER, "a"),
    ...hoursExchanges(MODELS.groq, "soma", SOMA, SOMA_ANSWER, "b")
  ];
  const timing = { clock, sttMs: 180, ttsMs: 240, modelMs: [475, 475, 325, 325] };
  const { result, requests } = await withReplay({ exchanges }, () =>
    withAudioApi(() => step3([recordUtterance(MISSION), recordUtterance(SOMA)], clock.now), timing));
  const [slow, fast] = result.result;
  assert.deepEqual(slow!.verdict.samples.map((s) => [s.stage, s.elapsedMs]), [["stt", 180], ["llm", 950], ["tts", 240]]);
  assert.deepEqual([slow!.verdict.kind, slow!.verdict.offendingStage, slow!.verdict.recommendedModel], [
    "DEGRADE", "llm", BUDGET.degradeModel
  ]);
  assert.deepEqual([fast!.verdict.kind, fast!.answeredBy], ["PASS", MODELS.groq]);
  assert.deepEqual(requests.map((r) => new URL(r.url).host), [
    "api.openai.com", "api.openai.com", "api.groq.com", "api.groq.com"
  ]);
  assert.equal(requests[2]!.view.model, "openai/gpt-oss-120b");
});

test("step 3: a turn over the whole budget is BREACH and also switches the model", async () => {
  const clock = simulatedClock();
  const timing = { clock, sttMs: 400, ttsMs: 400, modelMs: [400, 400] };
  const { result } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER) },
    () => withAudioApi(() => createCallLine({ clock: clock.now }).takeTurn(recordUtterance(MISSION)), timing)
  );
  assert.deepEqual([result.result.verdict.kind, result.result.verdict.totalMs], ["BREACH", 1600]);
});

test("step 4: new audio aborts the turn in progress; only the second question is answered", async (t) => {
  const log = printed(t);
  const { result, requests } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "soma", SOMA, SOMA_ANSWER) },
    () => withAudioApi(() => step4(recordUtterance(MISSION), recordUtterance(SOMA)))
  );
  const [first, second] = result.result;
  assert.equal(first!.status, "rejected");
  assert.equal(second?.status === "fulfilled" && second.value.responseText, SOMA_ANSWER);
  assert.equal(requests.length, 2, "the interrupted turn never reached the model");
  assert.deepEqual(result.calls.map((call) => call.api), ["transcriptions", "transcriptions", "speech"]);
  assert.deepEqual(lines(log), ["turn 1 interrupted: the caller spoke again", `turn 2 said: ${SOMA_ANSWER}`]);
});

test("step 5: the streamed turn reports each stage, captions the answer and speaks the first sentence while the model writes", async (t) => {
  const log = printed(t);
  const { result } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "soma", SOMA, SOMA_STREAMED_ANSWER) },
    () => withAudioApi(() => step5(recordUtterance(SOMA)))
  );
  const turn = result.result;
  assert.equal(turn.responseText, SOMA_STREAMED_ANSWER);
  assert.equal(turn.latencyDecision, undefined, "a streamed turn takes no timings");
  const out = lines(log);
  assert.deepEqual(out.filter((line) => line.startsWith("[")), ["[listening]", "[thinking]", "[speaking sentence 1]", "[speaking sentence 2]"]);
  const captions = out.filter((line) => line.startsWith("caption: ")).map((line) => JSON.parse(line.slice(9)) as string);
  assert.equal(captions.join(""), SOMA_STREAMED_ANSWER, "the captions join up to the answer");
  const lastCaption = out.map((line) => line.startsWith("caption: ")).lastIndexOf(true);
  assert.ok(out.indexOf("[speaking sentence 1]") < lastCaption, "the first sentence is spoken before the model has written the rest");
  assert.deepEqual(result.calls.map((call) => call.api), ["transcriptions", "speech", "speech"], "one speech request per sentence");
});

test("step 5: each sentence's audio reaches the screen whole, in order", async () => {
  const played: string[] = [];
  const screen = { status: () => {}, caption: () => {}, play: (chunk: Uint8Array) => { played.push(new TextDecoder().decode(chunk)); } };
  await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "soma", SOMA, SOMA_STREAMED_ANSWER) },
    () => withAudioApi(() => streamCall(recordUtterance(SOMA), screen))
  );
  assert.deepEqual(played, ["The Soma branch opens at 10:00 today.", "It closes at 20:00, ten hours after it opens."]);
});

test("step 6: a final frame on the caller's mic is a turn: transcribed, answered and spoken", async () => {
  const room = new FakeRoom();
  const mic = new FakeMicTrack("caller-mic");
  const speaker = new FakeSpeaker();
  const { result, requests } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "mission", MISSION, MISSION_ANSWER) },
    () => withAudioApi(async () => {
      await step6(room, mic, speaker);
      await mic.speak(MISSION);
    })
  );
  assert.equal(requests[0]!.view.messages.at(-1)!.text, MISSION, "the model sees the transcript as text");
  assert.deepEqual(requests[0]!.view.tools, ["branch_hours"]);
  assert.deepEqual(result.calls.map((call) => call.api), ["transcriptions", "speech"]);
  const turn = room.published.find((message) => message.kind === "realtime.turn.result");
  assert.equal((turn?.result?.output as { content: string }).content, MISSION_ANSWER);
  assert.deepEqual(speaker.played, [{ text: MISSION_ANSWER, contentType: "audio/wav" }]);
});

test("step 6: an interrupt command on the data channel stops the speaker", async () => {
  const room = new FakeRoom();
  const speaker = new FakeSpeaker();
  await withAudioApi(async () => {
    joinRoom(room, ["caller"], speaker);
    await room.send({ id: "c1", kind: "realtime.session.start" });
    await room.send({ id: "c2", kind: "realtime.response.interrupt" });
  });
  assert.equal(speaker.stopped, 1);
});

test("each Checkpoint block prints exactly what the page shows", async (t) => {
  const log = printed(t);
  const expected: Record<string, string[]> = {
    "1": ['tool branch_hours -> {"branch":"mission","opens":"09:00","closes":"18:00"}', `answer: ${MISSION_ANSWER}`],
    "2": [
      `heard: ${MISSION}`,
      `said: ${MISSION_ANSWER} (41 bytes of audio/wav)`,
      'audio API transcriptions {"file":"<audio/wav audio.wav>","languages[]":"en"}',
      `audio API speech {"input":"${MISSION_ANSWER}","voice":"alloy","response_format":"wav"}`
    ],
    "3": [
      `${MODELS.openai}: DEGRADE, 1370 ms, llm 950 ms > 800 ms`,
      `  said: ${MISSION_ANSWER}`,
      `${MODELS.groq}: PASS, 1070 ms`,
      `  said: ${SOMA_ANSWER}`
    ],
    "4": ["turn 1 interrupted: the caller spoke again", `turn 2 said: ${SOMA_ANSWER}`, "audio API: transcriptions, transcriptions, speech"],
    "5": [
      "[listening]",
      "[thinking]",
      'caption: "The Soma branch opens at 10:00 today. It closes"',
      "[speaking sentence 1]",
      "play: 37 bytes",
      'caption: " at 20:00, ten hours after it opens."',
      "[speaking sentence 2]",
      "play: 45 bytes",
      `said: ${SOMA_STREAMED_ANSWER}`
    ],
    "6": [
      "realtime.event realtime.session.started",
      "realtime.event realtime.input.appended",
      "realtime.event realtime.turn.committed",
      "realtime.event realtime.response.started",
      "realtime.event realtime.response.completed",
      "realtime.turn.result",
      `answer on the data channel: ${MISSION_ANSWER}`,
      `speaker played: ${MISSION_ANSWER} (audio/wav)`
    ]
  };
  assert.deepEqual(Object.keys(STEPS), Object.keys(expected));
  for (const [step, want] of Object.entries(expected)) {
    log.mock.resetCalls();
    await checkpoint(step);
    assert.deepEqual(lines(log), want, `checkpoint ${step}`);
  }
  await assert.rejects(checkpoint("9"), /No tutorial step 9/);
});

test("the agent definition is what every step builds on", async () => {
  assert.equal(branchLine.model, MODELS.openai);
  const { result } = await withReplay(
    { exchanges: hoursExchanges(MODELS.groq, "soma", SOMA, SOMA_ANSWER) },
    () => answer(SOMA, { model: MODELS.groq })
  );
  assert.equal(result.content, SOMA_ANSWER);
});

/** Record `words` into question.wav in a fresh directory, as a caller's recording. */
async function recording(t: TestContext, words: string) {
  const dir = await mkdtemp(join(tmpdir(), "omega-voice-call-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "question.wav");
  await writeFile(file, recordUtterance(words));
  return { dir, file };
}

test("run it on a real model: the model argument sends the model requests to that vendor", async (t) => {
  printed(t);
  for (const [model, host] of [
    [MODELS.anthropic, "api.anthropic.com"],
    [MODELS.google, "generativelanguage.googleapis.com"]
  ] as const) {
    const { dir, file } = await recording(t, MISSION);
    const { result, requests } = await withReplay(
      { exchanges: hoursExchanges(model, "mission", MISSION, MISSION_ANSWER) },
      () => withAudioApi(() => fromCommandLine([file, model]))
    );
    assert.deepEqual(requests.map((r) => new URL(r.url).host), [host, host], model);
    assert.deepEqual(result.calls.map((call) => call.api), ["transcriptions", "speech"], "speech stays on OpenAI");
    assert.equal(result.result.responseText, MISSION_ANSWER);
    const spoken = new TextDecoder().decode(await readFile(join(dir, "answer.wav")));
    assert.equal(spoken, MISSION_ANSWER, "the answer is written beside the recording");
  }
});

test("run it on a real model: a vertex: id signs in with the key file and calls Vertex AI", async (t) => {
  printed(t);
  const { file } = await recording(t, MISSION);
  const { result, requests } = await withReplay(
    { exchanges: hoursExchanges(MODELS.vertex, "mission", MISSION, MISSION_ANSWER) },
    () => withVertexKey(() => withAudioApi(() => fromCommandLine([file, MODELS.vertex])))
  );
  assert.deepEqual(requests.map((r) => new URL(r.url).host), ["aiplatform.googleapis.com", "aiplatform.googleapis.com"]);
  assert.equal(requests[0]!.view.model, "google/gemini-3.5-flash");
  assert.equal(result.tokens, 1, "one token exchange for the whole run");
  assert.equal(result.result.result.responseText, MISSION_ANSWER);
});

/** Set OMEGA_VERTEX_PROJECT for one test, and point the replay's Vertex AI requests at that project. */
function billTo<E extends { request: { url: string } }>(t: { after(fn: () => void): void }, project: string, exchanges: E[]): E[] {
  const saved = process.env.OMEGA_VERTEX_PROJECT;
  process.env.OMEGA_VERTEX_PROJECT = project;
  t.after(() => {
    if (saved === undefined) delete process.env.OMEGA_VERTEX_PROJECT;
    else process.env.OMEGA_VERTEX_PROJECT = saved;
  });
  return exchanges.map((exchange) => ({
    ...exchange,
    request: { ...exchange.request, url: exchange.request.url.replace("/projects/docs-project/", `/projects/${project}/`) }
  }));
}

test("model.ts: OMEGA_VERTEX_PROJECT names the project a vertex: id calls, ahead of the key file's", async (t) => {
  const { file } = await recording(t, MISSION);
  const exchanges = billTo(t, "billing-project", hoursExchanges(MODELS.vertex, "mission", MISSION, MISSION_ANSWER));
  const { requests } = await withReplay({ exchanges }, () =>
    withVertexKey(() => withAudioApi(() => fromCommandLine([file, MODELS.vertex])))
  );
  assert.deepEqual(requests.map((r) => new URL(r.url).pathname.split("/")[3]), ["billing-project", "billing-project"]);
});

test("model.ts: vendor ids build that vendor's provider; a vertex: id needs a key file", () => {
  assert.equal(providerFromModel(MODELS.anthropic).id, MODELS.anthropic);
  assert.throws(() => providerFromModel(MODELS.vertex, {}), /Vertex credentials are required/);
});

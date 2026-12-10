// The LiveKit voice example two ways. Keyless (CI): in stand-in rooms whose audio tracks carry PCM
// between participants (stand-in-livekit.ts), with a stand-in speech service (stand-in-speech.ts).
// Live: in a real LiveKit server, joined with @livekit/rtc-node, with real speech from a local
// speaches server, when both answer. The agent's model reply is recorded either way. Start them:
//   docker run -d --name omega-livekit -m 512m -p 127.0.0.1:57880:7880 -p 127.0.0.1:57881:7881 \
//     livekit/livekit-server:v1.13.8 --dev --bind 0.0.0.0 --node-ip 127.0.0.1
//   docker run -d --name omega-speaches -m 2g -p 127.0.0.1:58000:8000 ghcr.io/speaches-ai/speaches:0.9.0-rc.3-cpu
//   curl -X POST http://127.0.0.1:58000/v1/models/Systran/faster-whisper-tiny.en
//   curl -X POST http://127.0.0.1:58000/v1/models/speaches-ai/piper-en_US-amy-low
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/realtime/livekit/livekit-voice.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { dispose } from "@livekit/rtc-node";
import { decodeWav } from "@omega/realtime-room-provider";
import { isLoopbackHost, networkGuardInstalled, withReplay } from "@omega/core/testing";
import { createLiveKitSpeaker } from "@omega/realtime-room-provider";
import { accessToken, connectRoom } from "./livekit-agent.ts";
import { startVoiceDesk } from "./livekit-voice.ts";
import { StandInLiveKitServer, standInRtc } from "./stand-in-livekit.ts";
import { createStandInSpeech } from "./stand-in-speech.ts";
import { localSpeech } from "../speaches/local-speech.ts";
import { main as call } from "./livekit-voice-caller.ts";
import { ANSWER, RECORDED_VOICE, main as output } from "./livekit-voice-output.ts";

const LIVEKIT_URL = process.env.OMEGA_TEST_LIVEKIT_URL ?? "ws://127.0.0.1:57880";
const API_KEY = process.env.OMEGA_TEST_LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = process.env.OMEGA_TEST_LIVEKIT_API_SECRET ?? "secret";
const SPEECH_URL = process.env.OMEGA_TEST_SPEECH_BASE_URL ?? "http://127.0.0.1:58000/v1";

async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}
// The docs preload blocks every host but loopback, so a remote URL would only ever "not answer" and
// skip the live test green. Say so instead. (Run it without `--import ./examples/docs/_shared/preload.ts`
// to reach LiveKit Cloud; the workspace resolver is then yours to register.)
const remoteUrl = process.env.OMEGA_TEST_LIVEKIT_URL !== undefined && !isLoopbackHost(new URL(LIVEKIT_URL.replace(/^ws/, "http")).hostname);
const remoteBlocked = remoteUrl && networkGuardInstalled();
const live = !remoteBlocked && (await answers(LIVEKIT_URL.replace(/^ws/, "http"))) && (await answers(`${SPEECH_URL}/models`));

/** The words of a sentence, lower-cased, without punctuation. */
export const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);

test("keyless: the question's audio crosses the stand-in room, is transcribed, answered and spoken back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, speech } = await output();
  assert.equal(requests.length, 1, "one model call, for the one utterance");
  assert.equal(requests[0]!.view.messages.at(-1)!.text, "Where is order 88?", "the model sees the transcript as text, not audio");
  assert.equal(result.answer, ANSWER);
  assert.equal(result.spokenAnswer, ANSWER, "the caller transcribed the agent's voice track back to the answer");
  // The stand-in speech service names each sentence by its pitch, so each transcript proves the audio
  // crossed the room: the question at 300 Hz into the agent, the answer at 450 Hz back to the caller.
  assert.deepEqual(speech.calls.map((call) => [call.api, call.text, call.hz]), [
    ["speech", "Where is order 88?", 300],
    ["transcriptions", "Where is order 88?", 300],
    ["speech", ANSWER, 450],
    ["transcriptions", ANSWER, 450]
  ]);
  assert.deepEqual(log.mock.calls.map((entry) => entry.arguments[0]), [
    "caller heard: realtime.event realtime.session.started",
    "caller heard: realtime.event realtime.input.appended",
    "caller heard: realtime.event realtime.turn.committed",
    "caller heard: realtime.event realtime.response.started",
    "caller heard: realtime.event realtime.response.completed",
    "caller heard: realtime.turn.result",
    `answer on the data channel: ${ANSWER}`,
    `answer the caller heard spoken: ${ANSWER}`
  ]);
});

test("keyless: the desk ignores a bystander's microphone, and its voice track carries 16 kHz audio", async () => {
  const server = new StandInLiveKitServer();
  const speech = createStandInSpeech();
  await withReplay({ exchanges: [] }, async () => {
    const join = async (identity: string) => connectRoom(server.url, accessToken(server.apiKey, server.apiSecret, identity, "call-1"), server.newRoom(), true);
    const agentRoom = await join("desk-agent");
    const desk = await startVoiceDesk(agentRoom, ["caller"], speech, standInRtc);
    const bystander = await join("bystander");
    const mic = await createLiveKitSpeaker(standInRtc, bystander.localParticipant, { sampleRate: 16_000 });
    const spoken = await speech.synthesize({ text: "Cancel order 88" });
    await mic.play(spoken.audio, spoken.contentType);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(speech.calls.map((call) => call.api), ["speech"], "nothing transcribed: the bystander is not a caller");
    assert.equal(desk.voice.sampleRate, 16_000);
    assert.ok(desk.voice.trackSid?.startsWith("TR_stand_in_"));
    await mic.close();
    await desk.stop();
  });
});

test("live: OMEGA_TEST_LIVEKIT_URL names a remote host and the network guard is on", { skip: !remoteBlocked }, () => {
  assert.fail(`OMEGA_TEST_LIVEKIT_URL (${LIVEKIT_URL}) is not loopback, and the docs preload's network guard blocks it, so the live test cannot run. Point it at a local livekit-server, or run without --import ./examples/docs/_shared/preload.ts.`);
});

test("live: a spoken question crosses a real LiveKit room, and the spoken answer comes back", { skip: !live && "no LiveKit server or no speaches server answers", timeout: 120_000 }, async (t) => {
  t.after(() => dispose()); // rtc-node's native client keeps the process alive until disposed
  const log = t.mock.method(console, "log", () => {});
  const speech = localSpeech(SPEECH_URL);
  const roomName = `omega-voice-${process.pid}-${Date.now()}`;
  const { result, requests } = await withReplay({ exchanges: RECORDED_VOICE }, () =>
    call({ url: LIVEKIT_URL, apiKey: API_KEY, apiSecret: API_SECRET }, speech, "Where is order 88?", roomName));
  const asked = String(requests[0]?.view.messages.at(-1)?.text ?? "");
  const question = decodeWav(result.spokenQuestion);
  const answerAudio = decodeWav(result.answerWav);
  const lines = [
    ...log.mock.calls.map((entry) => String(entry.arguments[0])),
    `the model saw: ${asked}`,
    `question: ${(question.samples.length / question.sampleRate).toFixed(1)} s of speech at ${question.sampleRate} Hz`,
    `answer audio the caller recorded: ${(answerAudio.samples.length / answerAudio.sampleRate).toFixed(1)} s at ${answerAudio.sampleRate} Hz`
  ];
  // Printed for the page's captured block; the assertions below are what the test checks.
  process.stdout.write(`${lines.join("\n")}\n`);
  assert.equal(requests.length, 1, "one model call, for the one utterance");
  // A small speech model gets the content words right but not always the small ones: through the
  // room, faster-whisper-tiny.en hears "Where is order 88?" as "Where does order 88?" on some runs.
  for (const word of ["where", "order", "88"]) assert.ok(words(asked).includes(word), `"${word}" in the transcript the model saw: ${asked}`);
  assert.equal(result.answer, ANSWER);
  const spoken = words(result.spokenAnswer);
  for (const word of ["order", "packed", "ships", "tomorrow"]) assert.ok(spoken.includes(word), `"${word}" in what the caller heard: ${result.spokenAnswer}`);
  assert.ok(result.messages.some((message) => message.kind === "realtime.turn.result"));
});

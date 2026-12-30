// Step 6 of the voice agent tutorial in a LiveKit room, two ways. Keyless (CI): in stand-in rooms
// whose audio tracks carry PCM (integrations/realtime/livekit/stand-in-livekit.ts), with a stand-in
// speech service. Live: in a real LiveKit server, joined with @livekit/rtc-node, with real speech from
// a local speaches server, when both answer. The model's replies are recorded either way. Start them:
//   docker run -d --name omega-livekit -m 512m -p 127.0.0.1:57880:7880 -p 127.0.0.1:57881:7881 \
//     livekit/livekit-server:v1.13.8 --dev --bind 0.0.0.0 --node-ip 127.0.0.1
//   docker run -d --name omega-speaches -m 2g -p 127.0.0.1:58000:8000 ghcr.io/speaches-ai/speaches:0.9.0-rc.3-cpu
//   curl -X POST http://127.0.0.1:58000/v1/models/Systran/faster-whisper-tiny.en
//   curl -X POST http://127.0.0.1:58000/v1/models/speaches-ai/piper-en_US-amy-low
//   node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/tutorials/voice-agent/livekit-room.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import * as rtc from "@livekit/rtc-node";
import type { OmegaSpeechProvider } from "@future-agi/omega-core";
import { withReplay } from "@future-agi/omega-core/testing";
import type { LiveKitAudioSdk } from "@future-agi/omega-realtime-room-provider";
import { MODELS } from "../../_shared/models.ts";
import { accessToken, connectRoom } from "../../integrations/realtime/livekit/livekit-agent.ts";
import { askAloud } from "../../integrations/realtime/livekit/livekit-voice-caller.ts";
import { StandInLiveKitServer, standInRtc } from "../../integrations/realtime/livekit/stand-in-livekit.ts";
import { createStandInSpeech } from "../../integrations/realtime/livekit/stand-in-speech.ts";
import { localSpeech } from "../../integrations/realtime/speaches/local-speech.ts";
import { MISSION_ANSWER, hoursExchanges } from "./checkpoint.ts";
import { joinLiveKitRoom } from "./livekit-room.ts";

const LIVEKIT_URL = process.env.OMEGA_TEST_LIVEKIT_URL ?? "ws://127.0.0.1:57880";
const API_KEY = process.env.OMEGA_TEST_LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = process.env.OMEGA_TEST_LIVEKIT_API_SECRET ?? "secret";
const SPEECH_URL = process.env.OMEGA_TEST_SPEECH_BASE_URL ?? "http://127.0.0.1:58000/v1";
const QUESTION = "What time does the Mission branch close today?";

async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}
const live = (await answers(LIVEKIT_URL.replace(/^ws/, "http"))) && (await answers(`${SPEECH_URL}/models`));
const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);

type Server = { url: string; apiKey: string; apiSecret: string; newRoom: () => rtc.Room; sdk: LiveKitAudioSdk };

/** The tutorial's agent joins as `branch-line`; a caller asks QUESTION aloud. */
async function callBranchLine(server: Server, speech: OmegaSpeechProvider, roomName: string) {
  const token = (identity: string) => accessToken(server.apiKey, server.apiSecret, identity, roomName);
  const agent = await joinLiveKitRoom(server.url, token("branch-line"), "caller", { speech, room: server.newRoom(), sdk: server.sdk });
  const callerRoom = await connectRoom(server.url, token("caller"), server.newRoom(), true);
  try {
    return await askAloud(callerRoom, QUESTION, speech, "branch-line", server.sdk);
  } finally {
    await agent.leave();
    await callerRoom.disconnect();
  }
}

test("keyless: the caller's spoken question becomes a turn with the tool, and the answer comes back spoken", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const server = new StandInLiveKitServer();
  const speech = createStandInSpeech();
  const { result, requests } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "mission", QUESTION, MISSION_ANSWER) },
    () => callBranchLine({ ...server, newRoom: server.newRoom, sdk: standInRtc }, speech, "branch-line-call")
  );
  assert.equal(requests.length, 2, "the branch_hours call, then the answer");
  assert.equal(requests[0]!.view.messages.at(-1)!.text, QUESTION, "the model sees the transcript as text");
  assert.deepEqual(requests[0]!.view.tools, ["branch_hours"]);
  assert.equal(result.answer, MISSION_ANSWER);
  assert.equal(result.spokenAnswer, MISSION_ANSWER, "the caller transcribed the agent's voice track back to the answer");
  assert.deepEqual(speech.calls.map((call) => [call.api, call.hz]), [["speech", 300], ["transcriptions", 300], ["speech", 450], ["transcriptions", 450]]);
  assert.deepEqual(log.mock.calls.map((entry) => entry.arguments[0]).slice(-2), [
    `answer on the data channel: ${MISSION_ANSWER}`,
    `answer the caller heard spoken: ${MISSION_ANSWER}`
  ]);
});

test("live: step 6 in a real LiveKit room, with real speech in and out", { skip: !live && "no LiveKit server or no speaches server answers", timeout: 120_000 }, async (t) => {
  t.after(() => rtc.dispose()); // rtc-node's native client keeps the process alive until disposed
  const log = t.mock.method(console, "log", () => {});
  const speech = localSpeech(SPEECH_URL);
  const server = { url: LIVEKIT_URL, apiKey: API_KEY, apiSecret: API_SECRET, newRoom: () => new rtc.Room(), sdk: rtc };
  // The transcript's case and punctuation are the speech model's, so the recording matches on "branch".
  const { result, requests } = await withReplay(
    { exchanges: hoursExchanges(MODELS.openai, "mission", "branch", MISSION_ANSWER) },
    () => callBranchLine(server, speech, `omega-branch-line-${process.pid}-${Date.now()}`)
  );
  const asked = String(requests[0]?.view.messages.at(-1)?.text ?? "");
  const lines = [...log.mock.calls.map((entry) => String(entry.arguments[0])), `the model saw: ${asked}`];
  process.stdout.write(`${lines.join("\n")}\n`); // for the tutorial's captured block
  assert.equal(requests.length, 2, "the branch_hours call, then the answer");
  for (const word of ["what", "time", "mission", "branch", "close", "today"]) assert.ok(words(asked).includes(word), `"${word}" in the transcript: ${asked}`);
  assert.equal(result.answer, MISSION_ANSWER);
  for (const word of ["mission", "branch", "closes", "today"]) assert.ok(words(result.spokenAnswer).includes(word), `"${word}" in what the caller heard: ${result.spokenAnswer}`);
});

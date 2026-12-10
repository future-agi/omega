// A spoken call to the voice desk of livekit-voice.ts, for its tests and output block. The caller
// joins the room, speaks a question into its microphone track, and waits for two answers: the text on
// the data channel and the agent's voice on its audio track, which it transcribes to check what was
// said. `server.newRoom` and `server.sdk` are rtc-node's by default, and stand-ins in the keyless
// test. The voice agent tutorial's LiveKit test calls `askAloud` with its own agent.
import * as rtc from "@livekit/rtc-node";
import {
  decodeRealtimeDataChannelOutgoingMessage,
  type OmegaSpeechProvider,
  type RealtimeDataChannelOutgoingMessage
} from "@omega/core";
import {
  createLiveKitSpeaker,
  encodeWav,
  subscribeLiveKitAudioTracks,
  type LiveKitAudioSdk
} from "@omega/realtime-room-provider";
import { accessToken, connectRoom, type ConnectedRoom } from "./livekit-agent.ts";
import { startVoiceDesk } from "./livekit-voice.ts";

export type LiveKitVoiceServer = {
  url: string;
  apiKey: string;
  apiSecret: string;
  newRoom?: () => rtc.Room;
  sdk?: LiveKitAudioSdk;
};

/** `ms` of silence as a 16 kHz WAV file. */
const pause = (ms: number) => encodeWav(new Int16Array(16 * ms), 16_000);

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The caller's side of a spoken call: speak `question` into a microphone track of `callerRoom`, then
 * wait for the agent's answer on the data channel and in its voice, and transcribe the voice. Prints
 * what the caller heard. The agent must already be in the room as `agent`.
 */
export async function askAloud(callerRoom: ConnectedRoom, question: string, speech: OmegaSpeechProvider, agent = "desk-agent", sdk: LiveKitAudioSdk = rtc) {
  const messages: RealtimeDataChannelOutgoingMessage[] = [];
  let answered: (message: RealtimeDataChannelOutgoingMessage) => void = () => {};
  const textAnswer = new Promise<RealtimeDataChannelOutgoingMessage>((resolve) => { answered = resolve; });
  callerRoom.on(rtc.RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
    if (topic !== "omega.realtime" || participant?.identity !== agent) return;
    const message = decodeRealtimeDataChannelOutgoingMessage(payload);
    messages.push(message);
    if (message.kind === "realtime.turn.result") answered(message);
  });
  let heard: (wav: Uint8Array) => void = () => {};
  const voiceAnswer = new Promise<Uint8Array>((resolve) => { heard = resolve; });
  const ears = subscribeLiveKitAudioTracks(sdk, callerRoom, { // the agent's voice, one utterance
    identities: [agent],
    onUtterances: async (utterances) => {
      for await (const utterance of utterances) {
        heard(utterance.data as Uint8Array);
        return;
      }
    }
  });

  // Speak only once the agent has subscribed to the microphone, or the first words are lost.
  const agentListens = new Promise<void>((resolve) => callerRoom.once(rtc.RoomEvent.LocalTrackSubscribed, () => resolve()));
  const mic = await createLiveKitSpeaker(sdk, callerRoom.localParticipant, { trackName: "caller-mic", sampleRate: 16_000 });
  await within(agentListens, 10_000, "the agent to subscribe to the caller's microphone");
  const spoken = await speech.synthesize({ text: question, format: "wav" });
  await mic.play(pause(300), "audio/wav");
  await mic.play(spoken.audio, spoken.contentType);
  await mic.play(pause(1_000), "audio/wav");

  try {
    const result = await within(textAnswer, 30_000, "the answer on the data channel");
    const answerWav = await within(voiceAnswer, 30_000, "the agent's voice");
    const transcript = await speech.transcribe({ audio: answerWav, mimeType: "audio/wav", filename: "answer.wav" });
    const answer = String((result.result?.output as { content?: unknown } | undefined)?.content ?? "");
    const lines = messages
      .filter((message) => message.kind !== "realtime.event" || !["realtime.response.model_stream", "realtime.response.delta"].includes(message.event?.kind ?? ""))
      .map((message) => (message.kind === "realtime.event" ? `${message.kind} ${message.event?.kind}` : message.kind));
    for (const line of lines) console.log(`caller heard: ${line}`);
    console.log(`answer on the data channel: ${answer}`);
    console.log(`answer the caller heard spoken: ${transcript.text.trim()}`);
    return { messages, answer, spokenAnswer: transcript.text.trim(), answerWav, spokenQuestion: spoken.audio };
  } finally {
    ears.stop();
    await mic.close();
  }
}

export async function main(server: LiveKitVoiceServer, speech: OmegaSpeechProvider, question = "Where is order 88?", roomName = "voice-call-1") {
  const { url, apiKey, apiSecret, newRoom = () => new rtc.Room(), sdk = rtc } = server;
  const join = (identity: string) => connectRoom(url, accessToken(apiKey, apiSecret, identity, roomName), newRoom(), true);
  const agentRoom = await join("desk-agent");
  const desk = await startVoiceDesk(agentRoom, ["caller"], speech, sdk);
  const callerRoom = await join("caller");
  try {
    return await askAloud(callerRoom, question, speech, "desk-agent", sdk);
  } finally {
    await desk.stop();
    for (const room of [callerRoom, agentRoom]) await room.disconnect();
  }
}

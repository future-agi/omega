// Voice agent tutorial, step 6 in a real LiveKit room: the agent of room.ts joins with LiveKit's Node
// SDK, hears the caller's microphone track one utterance at a time, and speaks each answer on its own
// audio track. livekit-room.test.ts runs it in stand-in rooms, and in a real LiveKit server with a
// local speech server when both answer.
import * as rtc from "@livekit/rtc-node";
import type { OmegaSpeechProvider } from "@future-agi/omega-core";
import {
  createLiveKitSpeaker,
  subscribeLiveKitAudioTracks,
  type LiveKitAudioSdk
} from "@future-agi/omega-realtime-room-provider";
import { joinRoom } from "./room.ts";
import { createSpeech } from "./voice-turn.ts";

export interface LiveKitCall {
  readonly speech?: OmegaSpeechProvider;
  readonly room?: rtc.Room;
  readonly sdk?: LiveKitAudioSdk;
}

export async function joinLiveKitRoom(url: string, token: string, caller: string, call: LiveKitCall = {}) {
  const { speech = createSpeech(), room = new rtc.Room(), sdk = rtc } = call;
  await room.connect(url, token, { autoSubscribe: true, dynacast: false }); // (1)
  const local = room.localParticipant;
  if (local === undefined) throw new Error("connect() resolved without a local participant");
  const speaker = await createLiveKitSpeaker(sdk, local, { sampleRate: 16_000 }); // (2)
  const { adapter, listenTo } = joinRoom(room as rtc.Room & { localParticipant: rtc.LocalParticipant }, [caller], speaker, speech);
  const microphones = subscribeLiveKitAudioTracks(sdk, room, { // (3)
    identities: [caller],
    onUtterances: (utterances) => listenTo(utterances, caller) // (4)
  });
  return {
    adapter,
    speaker,
    async leave() {
      microphones.stop();
      adapter.stop();
      await speaker.close();
      await room.disconnect();
    }
  };
}

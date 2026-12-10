// A voice agent in a LiveKit room: it hears each caller's microphone track, one utterance per turn,
// answers on the data channel, and speaks the answer back into the room on its own audio track.
// livekit-voice.test.ts runs it in stand-in rooms in CI, and against a real LiveKit server and a
// local speech server (speaches) when both answer.
import * as rtc from "@livekit/rtc-node";
import {
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel,
  createRealtimeRoomDataChannelAdapter,
  type OmegaSpeechProvider
} from "@omega/core";
import {
  createLiveKitSpeaker,
  subscribeLiveKitAudioTracks,
  type LiveKitAudioSdk
} from "@omega/realtime-room-provider";
import type { ConnectedRoom } from "./livekit-agent.ts";

export async function startVoiceDesk(room: ConnectedRoom, callers: string[], speech: OmegaSpeechProvider, sdk: LiveKitAudioSdk = rtc) {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini")),
    speechProvider: speech // (1)
  });
  const voice = await createLiveKitSpeaker(sdk, room.localParticipant, { sampleRate: 16_000 }); // (2)
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    topic: "omega.realtime",
    agent: {
      id: "support-desk",
      name: "Support desk",
      instructions: "You answer callers in one short sentence.",
      model: "openai:gpt-4o-mini"
    },
    runtime,
    sessionId: "voice-call-1",
    allowedParticipantIdentities: callers,
    publishOptions: { destinationIdentities: callers },
    send: async (message) => { // (3)
      if (message.kind !== "realtime.turn.result") return;
      const text = String((message.result?.output as { content?: unknown } | undefined)?.content ?? "");
      const spoken = await speech.synthesize({ text, format: "wav" });
      await voice.play(spoken.audio, spoken.contentType);
    }
  }).start();
  adapter.addInterruptSink({ id: "voice", interrupt: () => voice.stop() }); // (4)
  const microphones = subscribeLiveKitAudioTracks(sdk, room, { // (5)
    identities: callers,
    onUtterances: (frames, caller) => {
      const heard = adapter.subscribeMediaFrameSource({
        frames,
        kind: "audio",
        participantIdentity: caller.identity,
        commitOnFinalFrame: true // (6)
      });
      heard.closed.catch((error: unknown) => console.error(`audio from ${caller.identity} failed: ${String(error)}`)); // (7)
    }
  });
  return {
    adapter,
    voice,
    async stop() {
      microphones.stop();
      adapter.stop();
      await voice.close();
    }
  };
}

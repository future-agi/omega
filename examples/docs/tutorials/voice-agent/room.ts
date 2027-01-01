// Voice agent tutorial, step 6: put the agent in a realtime room. Callers speak on their microphone
// track; the agent hears each utterance, answers on the room's data channel, and says it out loud.
// livekit-room.ts binds it to a real LiveKit room.
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  createRealtimeRoomDataChannelAdapter,
  type OmegaSpeechProvider,
  type RealtimeRoomLike,
  type RealtimeRoomMediaFrameSourceSubscriptionOptions
} from "@future-agi/omega-core";
import { branchHours, branchLine } from "./branch-desk.ts";
import { SPEAK, createSpeech } from "./voice-turn.ts";

/** Your room SDK's audio output. */
export interface Speaker {
  /** Resolves once the audio has played. */
  play(audio: Uint8Array, contentType: string): Promise<unknown>;
  stop(): void;
}
/** A caller's utterances: one media frame each, the last of an utterance marked `final`. */
type Utterances = RealtimeRoomMediaFrameSourceSubscriptionOptions["frames"];

export function joinRoom(room: RealtimeRoomLike, callers: readonly string[], speaker: Speaker, speech: OmegaSpeechProvider = createSpeech()) {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(createProviderFromModel(branchLine.model)),
    tools: new ToolRegistry().register(branchHours),
    speechProvider: speech, // (1)
    maxTurns: 1
  });
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    topic: "omega.realtime",
    allowedParticipantIdentities: callers, // (2)
    agent: { ...branchLine, tools: ["branch_hours"] }, // (3)
    runtime,
    sessionId: "branch-line-call",
    send: async (message) => { // (4)
      if (message.kind !== "realtime.turn.result") return;
      const text = String((message.result?.output as { content?: unknown }).content ?? "");
      const spoken = await speech.synthesize({ text, ...SPEAK });
      await speaker.play(spoken.audio, spoken.contentType);
    }
  });
  adapter.addInterruptSink({ id: "speaker", interrupt: () => speaker.stop() }); // (5)
  adapter.start();
  return {
    adapter,
    listenTo: (frames: Utterances, caller: string) => {
      const subscription = adapter.subscribeMediaFrameSource({
        frames,
        kind: "audio",
        participantIdentity: caller,
        commitOnFinalFrame: true // (6)
      });
      subscription.closed.catch((error: unknown) => console.error(`audio from ${caller} failed: ${String(error)}`)); // (7)
      return subscription;
    }
  };
}

export async function main(room: RealtimeRoomLike, mic: Utterances, speaker: Speaker) {
  const { adapter, listenTo } = joinRoom(room, ["caller"], speaker);
  const subscription = listenTo(mic, "caller");
  return { adapter, subscription };
}

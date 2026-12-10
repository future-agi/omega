// A room agent that speaks its answers: each turn result is synthesized and handed to your
// room SDK's audio output, and an interrupt command stops the playback.
import {
  OmegaRuntime,
  ProviderRegistry,
  createOmegaOpenAISpeechProvider,
  createProviderFromModel,
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike
} from "@omega/core";

/** Your room SDK's audio output: plays audio into the room, and stops it. */
export interface Speaker {
  play(audio: Uint8Array, contentType: string): Promise<unknown>;
  stop(): void;
}

export function answerOutLoud(room: RealtimeRoomLike, speaker: Speaker) {
  const speech = createOmegaOpenAISpeechProvider({
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY ?? ""
  });
  const adapter = createRealtimeRoomDataChannelAdapter({
    room,
    topic: "omega.realtime",
    allowedParticipantIdentities: ["caller"],
    agent: {
      id: "support-desk",
      name: "Support desk",
      instructions: "You answer callers in one short sentence.",
      model: "openai:gpt-4o-mini"
    },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini")),
      speechProvider: speech // (1)
    }),
    send: async (message) => { // (2)
      if (message.kind !== "realtime.turn.result") return;
      const output = message.result?.output as { content?: unknown } | undefined;
      if (typeof output?.content !== "string" || output.content === "") return;
      const spoken = await speech.synthesize({ text: output.content, format: "wav" }); // (3)
      await speaker.play(spoken.audio, spoken.contentType);
    }
  });
  adapter.addInterruptSink({ id: "speaker", interrupt: () => speaker.stop() }); // (4)
  adapter.start();
  return adapter;
}

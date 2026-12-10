// A room provider: it describes the room vendor, resolves the vendor's credentials, and binds the
// data-channel adapter to participants' media tracks, so a caller's voice commits a turn.
import {
  OmegaRuntime,
  ProviderRegistry,
  createEnvironmentOmegaSecretProvider,
  createOmegaOpenAISpeechProvider,
  createProviderFromModel,
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike,
  type RealtimeTransportAdapterTrackBinding
} from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

export const roomProvider = createOmegaRoomRealtimeProvider({
  id: "support-room",
  provider: "livekit",
  credentials: [ // (1)
    { id: "apiKey", use: "api_key", reference: { name: "ROOM_API_KEY" } },
    { id: "apiSecret", use: "api_secret", reference: { name: "ROOM_API_SECRET" } }
  ]
});

type Track = RealtimeTransportAdapterTrackBinding["track"];

export async function bindCaller(room: RealtimeRoomLike, mic: Track) {
  const secrets = createEnvironmentOmegaSecretProvider();
  const credentials = await roomProvider.resolveCredentials(secrets); // (2)
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini")),
    speechProvider: createOmegaOpenAISpeechProvider({ // (3)
      baseUrl: "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY ?? ""
    })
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
    runtime,
    sessionId: "call-2"
  });
  const binding = roomProvider.createBinding({
    adapter,
    credentialResolution: credentials, // (4)
    room: { id: "support-room-1", region: "eu" },
    participants: [{
      peer: { identity: "caller" },
      tracks: [{ id: "caller-mic", track: mic, commitOnFinalFrame: true }] // (5)
    }]
  });
  return { credentials, binding, adapter };
}

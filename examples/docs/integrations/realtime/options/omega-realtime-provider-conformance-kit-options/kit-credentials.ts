// The kit's credential options: resolve from a secret provider with fixed timestamps, or hand it a resolution.
import {
  createEnvironmentOmegaSecretProvider,
  createRealtimeRoomDataChannelAdapter,
  type RealtimeRoomLike
} from "@omega/core";
import {
  runOmegaRealtimeProviderConformanceKit,
  type OmegaRealtimeAdapterCredentialResolution
} from "@omega/realtime-adapter";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

export const deskRoom = createOmegaRoomRealtimeProvider({
  id: "desk-room",
  credentials: [{ id: "apiKey", use: "api_key", reference: { name: "ROOM_API_KEY" } }]
});
const agent = { id: "desk", name: "Desk", instructions: "Be brief.", model: "openai:gpt-4o-mini" };

export function certifyFromSecrets(room: RealtimeRoomLike, env: Record<string, string>) {
  return runOmegaRealtimeProviderConformanceKit({
    provider: deskRoom.adapter,
    secretProvider: createEnvironmentOmegaSecretProvider({ env }), // (1)
    credentialOptions: { resolvedAt: "2026-09-25T09:00:00.000Z", evaluatedAt: "2026-09-25T09:00:01.000Z" }, // (2)
    bindingFactory: ({ credentialResolution }) => deskRoom.createBinding({
      adapter: createRealtimeRoomDataChannelAdapter({ room, agent, allowedParticipantIdentities: ["caller"] }),
      ...(credentialResolution !== undefined ? { credentialResolution } : {})
    }),
    requiredMediaSources: 1, // (3)
    stats: false,
    interrupt: false
  });
}

export function certifyResolved(credentialResolution: OmegaRealtimeAdapterCredentialResolution) {
  return runOmegaRealtimeProviderConformanceKit({
    provider: deskRoom.adapter,
    credentialResolution, // (4)
    secretProvider: createEnvironmentOmegaSecretProvider(), // (5)
    stats: false,
    interrupt: false
  });
}

// OmegaRealtimeAdapterCredentialSpec: id, use, reference, required and metadata, and the provider's
// credentialLeasePolicy: how a provider's credentials resolve to ready, review_required or blocked.
import { createEnvironmentOmegaSecretProvider } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

export async function main(env: Record<string, string>) {
  const credentials = [
    { id: "apiKey", use: "api_key", reference: { name: "ROOM_API_KEY" } }, // (1)
    { id: "apiSecret", use: "api_secret", reference: { name: "ROOM_API_SECRET" } },
    { id: "region", use: "region", reference: { name: "ROOM_REGION" }, required: false } // (2)
  ] as const;
  const secrets = createEnvironmentOmegaSecretProvider({ env }); // (3)
  const plain = createOmegaRoomRealtimeProvider({ credentials });
  const strict = createOmegaRoomRealtimeProvider({
    credentials,
    credentialLeasePolicy: { requireVersion: true } // (4)
  });
  const resolved = await plain.resolveCredentials(secrets);
  return {
    status: resolved.status,
    missingOptional: resolved.optionalMissingCredentialIds,
    valueIds: Object.keys(resolved.values), // (5)
    strict: (await strict.resolveCredentials(secrets)).status
  };
}

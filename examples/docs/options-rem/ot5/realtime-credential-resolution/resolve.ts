// resolveCredentials(secretProvider, options): `resolvedAt` is the time recorded on each resolved
// credential, and `evaluatedAt` the time the lease policy is checked at. With `maxAgeMs`, the gap
// between the two decides whether the credentials are ready.
import { createEnvironmentOmegaSecretProvider } from "@omega/core";
import { createOmegaRoomRealtimeProvider } from "@omega/realtime-room-provider";

export async function main() {
  const room = createOmegaRoomRealtimeProvider({
    id: "desk-room",
    credentials: [{ id: "apiKey", use: "api_key", reference: { name: "ROOM_API_KEY" } }],
    credentialLeasePolicy: { maxAgeMs: 60_000 } // (1)
  });
  const secrets = createEnvironmentOmegaSecretProvider({ env: { ROOM_API_KEY: "test-room-key" } });

  const cases = {
    "30 s old": { resolvedAt: "2026-09-25T09:00:00Z", evaluatedAt: "2026-09-25T09:00:30Z" },
    "5 min old": { resolvedAt: "2026-09-25T09:00:00Z", evaluatedAt: "2026-09-25T09:05:00Z" },
    "defaults": {}, // (2)
    "not a time": { resolvedAt: "yesterday" } // (3)
  };
  for (const [label, options] of Object.entries(cases)) {
    const resolution = await room.resolveCredentials(secrets, options);
    const age = resolution.leaseEvaluation.findings.find((item) => item.kind === "resolved_age");
    const resolvedAt = resolution.records[0]?.evidence.resolvedAt;
    console.log(`${label.padEnd(10)} ${resolution.status.padEnd(8)} age ${age?.status}` +
      (label === "defaults" ? "" : `; resolvedAt ${resolvedAt}`));
  }
  return room;
}

if (process.argv[1] === import.meta.filename) await main();

// Test helper for filter.ts: a dispatch store holding three dispatches of rotation alerts.
// Two peers' publishers each dropped a key between two daily checks, so each history raises alerts.
// fx-desk's plan (production) was dispatched twice: a dry run at 09:06, then sent at 09:07.
// hotel-desk's plan (staging) was sent at 10:00, and its webhook answered 503.
import { createHmac } from "node:crypto";
import {
  InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore,
  createA2AAgentCardJwsSigningInput,
  createA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  createA2AAgentCardTrustProviderRotationHistory,
  createA2AAgentCardTrustProviderRotationSnapshot,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  verifyA2AAgentCardSignaturesWithTrustProviders,
  type JsonObject
} from "@omega/core";

// HS256 secrets of 32 bytes: a key set's oct key under 32 bytes is skipped (RFC 7518 section 3.2).
const OLD = { kid: "key-2026", secret: "fx-desk-card-signing-secret-2026" };
const NEW = { kid: "key-2027", secret: "fx-desk-card-signing-secret-2027" };
const jwk = (key: typeof OLD) =>
  ({ kty: "oct", kid: key.kid, alg: "HS256", k: Buffer.from(key.secret).toString("base64url") });

function sign(card: JsonObject, keys: (typeof OLD)[]): JsonObject {
  const signatures = keys.map((key) => {
    const input = createA2AAgentCardJwsSigningInput(card, { alg: "HS256", kid: key.kid });
    return { protected: input.split(".")[0]!, signature: createHmac("sha256", key.secret).update(input).digest("base64url") };
  });
  return { ...card, signatures };
}

async function historyOf(peerId: string) {
  const card = { name: peerId, version: "1.0.0", url: `http://127.0.0.1:4100/${peerId}` };
  const checks = [
    { observedAt: "2026-09-21T09:00:00.000Z", card: sign(card, [OLD, NEW]), keys: [jwk(OLD), jwk(NEW)] },
    { observedAt: "2026-09-22T09:00:00.000Z", card: sign(card, [NEW]), keys: [jwk(NEW)] }
  ];
  const snapshots = [];
  for (const check of checks) {
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(check.card, {
      trustProviders: [{ id: `${peerId}-keys`, jwks: { keys: check.keys } }],
      trustProviderRotationPolicy: { minActiveKeys: 2 }
    });
    snapshots.push(createA2AAgentCardTrustProviderRotationSnapshot({ report, observedAt: check.observedAt, peerId }));
  }
  return createA2AAgentCardTrustProviderRotationHistory(snapshots);
}

const sinks = [
  { id: "on-call", kind: "webhook" as const, target: "https://alerts.example/a2a", minSeverity: "critical" as const },
  { id: "audit-log", kind: "console" as const, minSeverity: "info" as const }
];

export async function filledStore() {
  const store = new InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore();
  const fx = createA2AAgentCardTrustProviderRotationAlertDeliveryPlan(await historyOf("fx-desk"), {
    generatedAt: "2026-09-22T09:05:00.000Z",
    releaseId: "fx-2026.09",
    agentId: "travel-desk",
    environment: "production",
    sinks
  });
  const hotel = createA2AAgentCardTrustProviderRotationAlertDeliveryPlan(await historyOf("hotel-desk"), {
    generatedAt: "2026-09-22T09:55:00.000Z",
    releaseId: "hotel-2026.09",
    agentId: "travel-desk",
    environment: "staging",
    sinks
  });
  const quiet = { consoleWriter: () => {} };
  await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(fx, {
    ...quiet, store, dispatchedAt: "2026-09-22T09:06:00.000Z"
  });
  await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(fx, {
    ...quiet, store, dryRun: false, dispatchedAt: "2026-09-22T09:07:00.000Z",
    httpPost: async () => ({ ok: true, status: 202 })
  });
  await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(hotel, {
    ...quiet, store, dryRun: false, dispatchedAt: "2026-09-22T10:00:00.000Z",
    httpPost: async () => ({ ok: false, status: 503 })
  });
  return store;
}

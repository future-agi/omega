// Trust providers: take the publisher's keys from a JSON Web Key Set, inline or fetched from its key
// server, instead of pasting each key in, and hold that key set to a rotation policy.
import {
  verifyA2AAgentCardSignaturesWithTrustProviders,
  type A2AAgentCardSignatureVerificationOptions,
  type JsonObject
} from "@omega/core";

const DAY = 24 * 60 * 60 * 1000;

export async function main(card: JsonObject, jwksUrl: string, jwks: JsonObject) {
  const fetched: string[] = [];
  const recording: typeof fetch = (input, init) => {
    fetched.push(new URL(String(input)).pathname); // (1)
    return fetch(input, init);
  };
  const keyServer = { id: "fx-keys", url: jwksUrl };
  const keysHeader = { "x-jwks-token": "keys-token" };
  const expiresAt = "2026-10-15T00:00:00Z";
  const expiring = { keys: (jwks.keys as JsonObject[]).map((key) => ({ ...key, expiresAt })) };
  const cases: [string, A2AAgentCardSignatureVerificationOptions][] = [
    ["inline JWKS", { trustProviders: [{ id: "pinned", jwks }] }], // (2)
    ["key server, header", {
      trustProviders: [keyServer],
      trustProviderHeaders: keysHeader, // (3)
      trustProviderFetch: recording
    }],
    ["key server, no header", { trustProviders: [keyServer], trustProviderFetch: recording }],
    ["kid not allowed", {
      trustProviders: [{ ...keyServer, headers: keysHeader, allowedKids: ["fx-2027"] }]
    }],
    ["jku, origin listed", {
      allowSignatureJku: true,
      allowedSignatureJkuOrigins: [new URL(jwksUrl).origin], // (4)
      trustProviderHeaders: keysHeader
    }],
    ["jku, origin not listed", { allowSignatureJku: true, trustProviderHeaders: keysHeader }], // (5)
    ["rotation: 2 active keys", {
      trustProviders: [{ id: "pinned", jwks }],
      trustProviderRotationPolicy: { minActiveKeys: 2, requireAlgorithmPins: true } // (6)
    }],
    ["rotation: renew in 30d", {
      trustProviders: [{ id: "pinned", jwks: expiring }],
      now: "2026-10-01T00:00:00Z",
      trustProviderRotationPolicy: { renewalWindowMs: 30 * DAY, now: "2026-10-01T00:00:00Z" } // (7)
    }]
  ];
  for (const [label, options] of cases) {
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, options);
    const issues = new Set([
      ...report.issues.map((issue) => issue.code),
      ...(report.trustProvider?.issues ?? []).map((issue) => issue.code),
      ...(report.trustProviderRotation?.issues ?? []).map((issue) => issue.code)
    ]);
    console.log(`${label.padEnd(24)} ok ${report.ok}; ${[...issues].join(", ") || "no issues"}`);
  }
  console.log(`fetched through trustProviderFetch: ${fetched.join(", ")}`);
}

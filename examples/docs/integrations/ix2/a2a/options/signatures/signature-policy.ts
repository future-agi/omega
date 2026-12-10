// signaturePolicy: check that the Agent Card was signed by a key you trust before sending anything
// to the endpoint it names.
import { randomBytes } from "node:crypto";
import {
  A2AClientError,
  A2AHttpClient,
  verifyA2AAgentCardSignatures,
  type A2AAgentCardSignatureVerificationOptions
} from "@omega/core";

export async function main(cardUrl: string, card: Record<string, unknown>, secret: string) {
  const headers = { Authorization: "Bearer fx-token" };
  const another = randomBytes(32).toString("base64url"); // a secret of 32 bytes or more, not the publisher's
  for (const [label, key] of [["the publisher's key", secret], ["another key", another]]) {
    const client = new A2AHttpClient({
      agentCardUrl: cardUrl,
      headers,
      signaturePolicy: { mode: "enforce", trustedKeys: { "fx-2026": key! } } // (1)
    });
    try {
      const exchange = await client.sendMessage({ content: "100 USD to EUR" });
      const kid = exchange.agentCardSignature?.verifiedKid;
      console.log(`enforce, ${label}: sent; verified ${kid}`);
    } catch (error) {
      if (!(error instanceof A2AClientError)) throw error;
      const codes = error.details.signature?.issues.map((issue) => issue.code);
      console.log(`enforce, ${label}: refused before sending: ${codes}`);
    }
  }

  const { signatures: _signatures, ...unsigned } = card;
  const keyed = { kid: "fx-2026", key: secret };
  const cases: [string, Record<string, unknown>, A2AAgentCardSignatureVerificationOptions][] = [
    ["unsigned, requireSignature", unsigned, { requireSignature: true }], // (2)
    ["only ES256 allowed", card, { keyStore: [keyed], allowedAlgorithms: ["ES256"] }],
    ["key revoked", card, { keyStore: [{ ...keyed, revoked: true }] }], // (3)
    ["key expired", card, { keyStore: [{ ...keyed, expiresAt: "2026-06-30T00:00:00Z" }] }],
    ["key pinned to RS256", card, { keyStore: [{ ...keyed, alg: "RS256" }] }], // (4)
    ["as of 2026-01-01", card, {
      keyStore: [{ ...keyed, expiresAt: "2026-06-30T00:00:00Z" }],
      now: "2026-01-01T00:00:00Z" // (5)
    }]
  ];
  for (const [label, candidate, options] of cases) {
    try {
      const report = verifyA2AAgentCardSignatures(candidate as never, options);
      const codes = report.issues.map((issue) => issue.code).join(", ") || "none";
      console.log(`${label.padEnd(26)} ok ${report.ok}; issues: ${codes}`);
    } catch (error) {
      if (!(error instanceof A2AClientError)) throw error;
      console.log(`${label.padEnd(26)} refused: ${error.name}`);
    }
  }
}

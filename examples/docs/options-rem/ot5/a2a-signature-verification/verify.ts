// A2AAgentCardSignatureVerificationOptions: the options of the verify functions you call yourself.
// They are the signature policy's fields without `mode`; which function you call decides whether
// the key-server fields are used.
import {
  resolveA2AAgentCardTrustProviders,
  verifyA2AAgentCardSignatures,
  verifyA2AAgentCardSignaturesWithTrustProviders,
  type A2AAgentCardSignatureVerificationOptions,
  type JsonObject
} from "@omega/core";

export async function main(card: JsonObject, unsigned: JsonObject, jwks: JsonObject) {
  const options: A2AAgentCardSignatureVerificationOptions = {
    trustProviders: [{ id: "fx-keys", jwks }], // (1)
    allowedAlgorithms: ["HS256"],
    now: "2026-09-25T09:00:00Z"
  };
  const offline = verifyA2AAgentCardSignatures(card, options); // (2)
  const online = await verifyA2AAgentCardSignaturesWithTrustProviders(card, options); // (3)
  const keySet = await resolveA2AAgentCardTrustProviders(card, options); // (4)
  const lenient = verifyA2AAgentCardSignatures(unsigned, {}); // (5)
  const strict = verifyA2AAgentCardSignatures(unsigned, { requireSignature: true });

  const issues = (report: { issues: readonly { code: string }[] }) =>
    report.issues.map((issue) => issue.code).join(", ") || "no issues";
  console.log(`sync, trustProviders:  ok ${offline.ok}; ${issues(offline)}`);
  const verified = `verified ${online.verifiedKid}; mode ${online.mode}`;
  console.log(`async, trustProviders: ok ${online.ok}; ${verified}`);
  const keys = `${keySet.resolvedKeyCount} key for ${keySet.requestedKids}`;
  console.log(`key set only:          ok ${keySet.ok}; ${keys}`);
  console.log(`unsigned:              ok ${lenient.ok}; ${issues(lenient)}`);
  console.log(`unsigned, required:    ok ${strict.ok}; ${issues(strict)}`);
  return { offline, online, keySet, lenient, strict };
}

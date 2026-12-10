// Test helper: what a remote agent's publisher does. It signs the Agent Card with an HS256 JWS and
// publishes the same secret as an `oct` JSON Web Key.
import { createHmac } from "node:crypto";
import { createA2AAgentCardJwsSigningInput, type JsonObject } from "@omega/core";

export const KID = "fx-2026";
export const SECRET = "fx-desk-card-signing-secret-2026"; // 32 bytes: HS256 needs at least 32 (RFC 7518 section 3.2)

export const CARD: JsonObject = {
  name: "fx-desk",
  description: "Quotes currency conversions at today's rate.",
  version: "1.0.0",
  protocolVersion: "0.3.0",
  url: "http://127.0.0.1:4100/a2a",
  capabilities: { streaming: false },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "fx-quote", name: "FX quote", description: "Convert an amount.", tags: ["fx"] }]
};

export function signCard(card: JsonObject, kid = KID, secret = SECRET): JsonObject {
  const header = { alg: "HS256", kid };
  const input = createA2AAgentCardJwsSigningInput(card, header);
  const signature = createHmac("sha256", secret).update(input).digest("base64url");
  return { ...card, signatures: [{ protected: input.split(".")[0]!, signature }] };
}

export const JWKS: JsonObject = {
  keys: [{ kty: "oct", kid: KID, alg: "HS256", k: Buffer.from(SECRET).toString("base64url") }]
};

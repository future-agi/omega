// Test helper for the signature examples: what the remote agent's publisher does, signing its Agent
// Card with a JWS (HS256 here, with a shared secret) that the client can check.
import { createHmac } from "node:crypto";
import { createA2AAgentCardJwsSigningInput } from "@omega/core";

export interface SignOptions {
  readonly kid: string;
  readonly secret: string;
  /** A URL where the publisher's keys are, named in the signature's protected header. */
  readonly jku?: string;
}

export function signCard(card: Record<string, unknown>, options: SignOptions): Record<string, unknown> {
  const header = { alg: "HS256", kid: options.kid, ...(options.jku !== undefined ? { jku: options.jku } : {}) };
  const input = createA2AAgentCardJwsSigningInput(card as never, header);
  const signature = createHmac("sha256", options.secret).update(input).digest("base64url");
  return { ...card, signatures: [{ protected: input.split(".")[0], signature }] };
}

/** The same secret as an `oct` JSON Web Key, the form a key server publishes. */
export function octJwk(kid: string, secret: string, extra: Record<string, unknown> = {}) {
  return { kty: "oct", kid, alg: "HS256", k: Buffer.from(secret).toString("base64url"), ...extra };
}

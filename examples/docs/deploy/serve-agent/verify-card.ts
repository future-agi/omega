import { createPublicKey, verify } from "node:crypto";
import { createA2AAgentCardJwsSigningInput } from "@omega/core";

// Check the EdDSA signature on an Omega-served 0.3 card against the key at /.well-known/jwks.json.
export async function main(origin: string, token: string) {
  const card = await (await fetch(`${origin}/a2a/helper/.well-known/agent-card.json`, {
    headers: { authorization: `Bearer ${token}` }
  })).json() as { signatures: { protected: string; signature: string }[] };
  const jwks = await (await fetch(`${origin}/.well-known/jwks.json`)).json() as { keys: { kid: string }[] };
  const { protected: encoded, signature } = card.signatures[0]!;
  const header = JSON.parse(Buffer.from(encoded, "base64url").toString()) as { kid: string };
  const jwk = jwks.keys.find((key) => key.kid === header.kid)!;
  const signed = createA2AAgentCardJwsSigningInput(card, header);
  return verify(null, Buffer.from(signed), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(signature, "base64url"));
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2] ?? "http://127.0.0.1:8080", process.argv[3] ?? ""));

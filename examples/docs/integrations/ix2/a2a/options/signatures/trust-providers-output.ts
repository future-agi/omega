// Run trust-providers.ts: the stand-in FX desk signs its card with kid fx-2026 and names its key
// server (GET /jwks.json, which needs the x-jwks-token header) in the signature's jku.
import type { JsonObject } from "@omega/core";
import { startPeer } from "../../peer.ts";
import { octJwk, signCard } from "./sign-card.ts";
import { main as example } from "./trust-providers.ts";

const SECRET = "fx-desk-card-signing-secret-2026"; // 32 bytes: HS256 needs at least 32 (RFC 7518 section 3.2)

export async function main() {
  const jwks = { keys: [octJwk("fx-2026", SECRET)] };
  let jwksUrl = "";
  const peer = await startPeer({
    token: "fx-token",
    jwks,
    jwksToken: "keys-token",
    sign: (card) => signCard(card, { kid: "fx-2026", secret: SECRET, jku: jwksUrl })
  });
  jwksUrl = `${peer.base}/jwks.json`;
  try {
    await example(peer.card() as JsonObject, jwksUrl, jwks);
    return { peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

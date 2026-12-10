// Run signature-policy.ts against a stand-in FX desk whose card is signed with HS256.
import { startPeer } from "../../peer.ts";
import { main as example } from "./signature-policy.ts";
import { signCard } from "./sign-card.ts";

export const SECRET = "fx-desk-card-signing-secret-2026"; // 32 bytes: HS256 needs at least 32 (RFC 7518 section 3.2)

export async function main() {
  const peer = await startPeer({ token: "fx-token", sign: (card) => signCard(card, { kid: "fx-2026", secret: SECRET }) });
  try {
    await example(peer.cardUrl, peer.card(), SECRET);
    return { peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

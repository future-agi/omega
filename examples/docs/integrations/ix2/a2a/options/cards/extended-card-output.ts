// Run extended-card.ts against the stand-in FX desk: its public card lists one skill, its extended
// card two.
import { startPeer } from "../../peer.ts";
import { main as example } from "./extended-card.ts";

export async function main() {
  const peer = await startPeer({ token: "fx-token" });
  try {
    await example(peer.cardUrl);
    return { peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

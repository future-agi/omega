// Run card-and-endpoint.ts against the stand-in FX desk. The inline card names a URL nothing listens
// on, so the call works only because endpointUrl replaces it.
import { startPeer } from "../../peer.ts";
import { main as example } from "./card-and-endpoint.ts";

export async function main() {
  const peer = await startPeer({ token: "fx-token" });
  try {
    const card = { ...peer.card(), url: "http://127.0.0.1:9/a2a" };
    await example(peer.cardUrl, card, `${peer.base}/a2a`);
    return { peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

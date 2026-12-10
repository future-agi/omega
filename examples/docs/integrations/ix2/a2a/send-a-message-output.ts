// Run send-a-message.ts against the stand-in FX desk, which requires the bearer token.
import { startPeer } from "./peer.ts";
import { main as example } from "./send-a-message.ts";

export async function main(token = "fx-token") {
  const peer = await startPeer({ token: "fx-token" });
  try {
    const exchange = await example(peer.cardUrl, token);
    return { exchange, peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

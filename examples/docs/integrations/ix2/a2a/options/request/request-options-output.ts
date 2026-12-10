// Run request-options.ts against the stand-in FX desk.
import { startPeer } from "../../peer.ts";
import { main as example } from "./request-options.ts";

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

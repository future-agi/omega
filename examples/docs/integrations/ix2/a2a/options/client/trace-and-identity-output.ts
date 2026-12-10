// Run trace-and-identity.ts against the stand-in FX desk.
import { startPeer } from "../../peer.ts";
import { main as example } from "./trace-and-identity.ts";

export async function main() {
  const peer = await startPeer({ token: "fx-token" });
  try {
    return await example(peer.cardUrl);
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

// Run as-a-tool.ts against the stand-in FX desk, with the model's replies served from recordings.
import { withReplay } from "@omega/core/testing";
import { createFxDesk, main as example } from "./as-a-tool.ts";
import { startPeer } from "./peer.ts";
import { ASK_FX_DESK } from "./replies.ts";

export async function main() {
  const peer = await startPeer({ token: "fx-token" });
  try {
    const fxDesk = createFxDesk(peer.cardUrl, "fx-token"); // built before the replay takes over fetch
    const { result, requests } = await withReplay({ exchanges: ASK_FX_DESK }, () => example(fxDesk));
    return { result, requests, peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

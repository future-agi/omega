// Run send-input.ts against the stand-in FX desk, reading back the params of each message/send.
import { A2AHttpClient } from "@omega/core";
import { startPeer } from "../../peer.ts";
import { main as example } from "./send-input.ts";

export async function main() {
  const peer = await startPeer({ token: "fx-token" });
  try {
    const client = new A2AHttpClient({ agentCardUrl: peer.cardUrl, headers: { Authorization: "Bearer fx-token" } });
    await example(client, () => peer.rpc().at(-1)!.params);
    return { peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

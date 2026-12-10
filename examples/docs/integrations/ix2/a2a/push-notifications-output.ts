// Run push-notifications.ts against the stand-in FX desk, after one message so task-1 exists.
import { A2AHttpClient } from "@omega/core";
import { startPeer } from "./peer.ts";
import { main as example } from "./push-notifications.ts";

export async function main() {
  const peer = await startPeer({ token: "fx-token" });
  try {
    const client = new A2AHttpClient({
      agentCardUrl: peer.cardUrl,
      headers: { Authorization: "Bearer fx-token" }
    });
    await client.sendMessage({ content: "100 USD to EUR" });
    await example(client, "push-token-registered-with-the-peer");
    return { peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

// Run follow-a-task.ts against the stand-in FX desk.
import { A2AHttpClient } from "@omega/core";
import { main as example } from "./follow-a-task.ts";
import { startPeer } from "./peer.ts";

export async function main() {
  const peer = await startPeer({ token: "fx-token" });
  try {
    const client = new A2AHttpClient({
      agentCardUrl: peer.cardUrl,
      headers: { Authorization: "Bearer fx-token" }
    });
    await example(client);
    return { peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

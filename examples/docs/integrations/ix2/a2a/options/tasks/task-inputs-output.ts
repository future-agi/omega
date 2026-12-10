// Run task-inputs.ts against the stand-in FX desk, with two tasks in place: task-1 finished and
// task-2 still running.
import { A2AHttpClient } from "@omega/core";
import { startPeer } from "../../peer.ts";
import { main as example } from "./task-inputs.ts";

export async function main() {
  const peer = await startPeer({ token: "fx-token" });
  try {
    const client = new A2AHttpClient({ agentCardUrl: peer.cardUrl, headers: { Authorization: "Bearer fx-token" } });
    await client.sendMessage({ content: "100 USD to EUR" });
    await client.sendMessage({ content: "Quote 100 USD to GBP later" });
    await example(client, () => peer.rpc().at(-1)!.params);
    return { peer };
  } finally {
    await peer.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

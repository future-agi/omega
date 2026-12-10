// Run cli-flow.ts in a temporary directory against the stand-in FX desk.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./cli-flow.ts";
import { startPeer } from "./peer.ts";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-a2a-cli-"));
  const peer = await startPeer({ token: "fx-token" });
  try {
    return { ...(await example(dir, peer, "fx-token")), peer };
  } finally {
    await peer.close();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

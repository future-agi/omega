// The stand-in FX desk of peer.ts as its own process, for the interop test: it starts the peer with
// no auth requirement and prints its card URL on the first line of stdout, then serves until killed.
//   node --import tsx examples/docs/integrations/ix2/a2a/peer-process.ts
import { startPeer } from "./peer.ts";

export async function main() {
  const peer = await startPeer({ open: true });
  process.stdout.write(`${peer.cardUrl}\n`);
  return peer;
}

if (process.argv[1] === import.meta.filename) await main();

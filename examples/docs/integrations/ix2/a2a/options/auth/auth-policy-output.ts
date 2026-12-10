// Run auth-policy.ts against two stand-in FX desks: one whose card asks for a bearer token (and
// which answers 401 without it), and one whose card asks for nothing.
import { startPeer } from "../../peer.ts";
import { main as example } from "./auth-policy.ts";

export async function main() {
  const secured = await startPeer({ token: "fx-token" });
  const open = await startPeer({ open: true });
  try {
    await example(secured.cardUrl, open.cardUrl);
    return { secured, open };
  } finally {
    await secured.close();
    await open.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();

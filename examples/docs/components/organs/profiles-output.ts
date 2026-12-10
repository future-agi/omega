// Run profiles.ts on recorded replies and print what it prints, for the page's output block.
import { withReplay } from "@omega/core/testing";
import { main as example } from "./profiles.ts";
import { PROFILES } from "./replies.ts";

export async function main() {
  delete process.env.OMEGA_LIVE_MODEL;
  return withReplay({ exchanges: PROFILES }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();

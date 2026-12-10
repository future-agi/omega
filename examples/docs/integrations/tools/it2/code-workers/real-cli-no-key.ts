// Run real-cli.ts as if ANTHROPIC_API_KEY and another variable were both set in your shell. Only the
// variable the manifest names is copied into the profile. Nothing is started.
import { main as example } from "./real-cli.ts";

export const HOST_ENV = { ANTHROPIC_API_KEY: "placeholder-key", UPSTREAM_TOKEN: "placeholder-token" };

export async function main() {
  return example(HOST_ENV);
}

if (process.argv[1] === import.meta.filename) await main();

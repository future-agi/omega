// Run runtime.ts as if DEPLOY_REGION and UPSTREAM_TOKEN were both set in your shell. The worker sees
// only the variable its manifest names.
import { main as example } from "./runtime.ts";

export const HOST_ENV = { DEPLOY_REGION: "eu-west-1", UPSTREAM_TOKEN: "placeholder-token" };

export async function main() {
  return example(HOST_ENV);
}

if (process.argv[1] === import.meta.filename) await main();

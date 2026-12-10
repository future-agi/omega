// Run tenancy-and-identity.ts with no API key and no network, against its recorded replies, so the
// page's output block can be re-run in CI. It prints what the example prints.
import { withReplay } from "@omega/core/testing";
import { main as example } from "./tenancy-and-identity.ts";
import { TENANCY_EXCHANGES } from "./tenancy-and-identity-replies.ts";

export async function main() {
  const { result } = await withReplay({ exchanges: TENANCY_EXCHANGES }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();

// The command behind the page's "Check that it works" block: runs isolate-tenants.ts against three
// recorded OpenAI turns and prints what each run recalled. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as isolate } from "./isolate-tenants.ts";
import { HELPDESK } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: HELPDESK }, isolate);
}

if (process.argv[1] === import.meta.filename) await main();

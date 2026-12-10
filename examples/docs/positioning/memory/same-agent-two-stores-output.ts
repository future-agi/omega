// The command behind the memory landing page's output block: runs same-agent-two-stores.ts against
// its recorded replies, with the real pgvector driver talking to an in-process stand-in for
// PostgreSQL. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { pgStandIn } from "../../integrations/memory/m06/pgvector-stand-in.ts";
import { TWO_STORES } from "./replies.ts";
import { main as example } from "./same-agent-two-stores.ts";

export async function main() {
  const database = pgStandIn();
  const { result } = await withReplay({ exchanges: TWO_STORES }, () => example({ client: database }));
  return { result, database };
}

if (process.argv[1] === import.meta.filename) await main();

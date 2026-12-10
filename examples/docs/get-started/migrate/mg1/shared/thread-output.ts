// An output block on the migration pages: thread.ts against recorded OpenAI replies (no key, no
// network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/shared/thread-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./thread.ts";
import { THREADS } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: THREADS }, example);
}

if (process.argv[1] === import.meta.filename) await main();

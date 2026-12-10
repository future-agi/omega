// An output block on the migration pages: contact-info.ts against recorded OpenAI replies (no key, no
// network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/shared/contact-info-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./contact-info.ts";
import { CONTACT } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: CONTACT }, example);
}

if (process.argv[1] === import.meta.filename) await main();

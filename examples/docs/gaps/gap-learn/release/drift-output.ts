// The command behind the output block of the route-drift example: it runs the example in a new
// empty directory against the scripted models its test uses (no key, no network), prints what it
// prints, and removes the directory afterwards.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/release/drift-output.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./drift.ts";
import { anthropicResponder, openaiResponder } from "./nightly-replies.ts";
import { withVendorsReplay } from "./vendors-replay.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "drift-"));
  const responders = {
    "openai:gpt-4o-mini": openaiResponder(),
    "anthropic:claude-sonnet-4-6": anthropicResponder()
  };
  try {
    return await withVendorsReplay(responders, () => example(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

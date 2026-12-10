// The command behind the output block of the nightly example: it runs the example in a new empty
// directory against the scripted models its test uses (no key, no network) and prints what it
// prints. The directory is removed afterwards.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/release/nightly-output.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./nightly.ts";
import { anthropicResponder, openaiResponder } from "./nightly-replies.ts";
import { withVendorsReplay } from "./vendors-replay.ts";

export async function main(keep = false) {
  const dir = mkdtempSync(join(tmpdir(), "nightly-"));
  const responders = {
    "openai:gpt-4o-mini": openaiResponder(),
    "anthropic:claude-sonnet-4-6": anthropicResponder()
  };
  try {
    const run = await withVendorsReplay(responders, () => example(dir));
    return { ...run, dir };
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

// The command behind the toolkit page's minimal-example output block: it runs minimal.ts in a
// fresh workspace against the recorded OpenAI replies and prints what the example prints.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/it1/toolkit/minimal-output.ts
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@omega/core/testing";
import { main as example } from "./minimal.ts";
import { WRITE_THEN_READ } from "./replies.ts";

export async function main() {
  const workspace = await mkdtemp(join(tmpdir(), "omega-toolkit-"));
  try {
    const { result, requests } = await withReplay({ exchanges: WRITE_THEN_READ }, () => example(workspace));
    return { result, requests, file: await readFile(join(workspace, "TODO.md"), "utf8") };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

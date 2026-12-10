// The command behind the quickstart's output block: runs quickstart.ts against the recorded responses
// in a new workspace and prints what it prints, then the file it wrote. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/omega-agents/quickstart-output.ts
import { readFile } from "node:fs/promises";
import path from "node:path";
import { withReplay } from "@omega/core/testing";
import { main as example } from "./quickstart.ts";
import { inWorkspace, QUICKSTART_REPLAY } from "./quickstart-replay.ts";

export async function main() {
  return inWorkspace(async (root) => {
    const { result } = await withReplay(QUICKSTART_REPLAY, () => example(root));
    console.log(`summary.md: ${(await readFile(path.join(root, "summary.md"), "utf8")).trimEnd()}`);
    return result;
  });
}

if (process.argv[1] === import.meta.filename) await main();

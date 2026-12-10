// The command behind the "Keep suites and runs" output block: runs keep-runs.ts against recorded
// OpenAI replies, in a temporary store that it removes afterwards.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@omega/core/testing";
import { main as example } from "./keep-runs.ts";
import { BASELINE_AND_CANDIDATE_REPLIES } from "./replies.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-evals-store-"));
  try {
    const { result } = await withReplay({ exchanges: BASELINE_AND_CANDIDATE_REPLIES }, () =>
      example(join(dir, "evals.json"))
    );
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

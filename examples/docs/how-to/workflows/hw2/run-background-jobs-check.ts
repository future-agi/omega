// The command behind "Run background jobs"'s "Check that it works": the page's `main` against
// recorded model replies, with its store in a temporary directory. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay } from "@omega/core/testing";
import { jobExchanges } from "./replies.ts";
import { main as runBackgroundJobs } from "./run-background-jobs.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-jobs-check-"));
  try {
    const storePath = join(dir, "runs.sqlite");
    const { result } = await withReplay({ exchanges: jobExchanges }, () => runBackgroundJobs(storePath));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

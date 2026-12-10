// The command behind "Share a queue fairly"'s "Check that it works": the page's `main` with its
// event log in a temporary directory and a simulated clock (each job takes one second), then the
// share of the first eight leases. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as shareAQueueFairly } from "./share-a-queue-fairly.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-queue-check-"));
  try {
    const result = await shareAQueueFairly(join(dir, "triage-queue.jsonl"));
    const firstEight = [...result.first, ...result.later].slice(0, 8);
    const share = ["acme", "beta", "gamma"]
      .map((tenant) => `${tenant} ${firstEight.filter((job) => job.startsWith(`${tenant}/`)).length}`);
    console.log(`first 8 leases: ${share.join(", ")}`);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

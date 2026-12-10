// The command behind the run-store example's output block. It keeps the store in a new temporary
// directory, so it never writes .omega/ into the directory you run it from. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workflowRunContinuations } from "@omega/core";
import { main as example } from "./run-store.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-run-store-"));
  try {
    const result = await example(join(dir, "workflow-runs.json"));
    const { queue, saved, remaining, all } = result;
    console.log(`waiting for a person: ${queue.length}`);
    for (const request of queue) {
      console.log(`  ${request.approvalId} on step ${request.nodeId}: ${request.reason}`);
    }
    const sameId = saved.id === queue[0]!.runId;
    console.log(`after the answer: ${saved.status}, output ${JSON.stringify(saved.run.output)}, same record id: ${sameId}`);
    const sources = workflowRunContinuations(saved).map((continuation) => continuation.source);
    console.log(`continued by: ${sources.join(", ")}`);
    console.log(`records in the store: ${all.length}; still waiting: ${remaining.length}`);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

// The command behind "Wait for a reply"'s "Check that it works": the page's code against recorded
// model replies, with its store in a temporary directory. It starts the ticket, delivers the reply,
// tries to deliver it a second time, and reads the store. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileWorkflowRunStore, workflowRunContinuations } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { CUSTOMER_REPLY, askExchange, resolveExchange } from "./replies.ts";
import { deliverReply, main as waitForAReply } from "./wait-for-a-reply.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-wait-check-"));
  try {
    const storePath = join(dir, "workflow-runs.json");
    const exchanges = [askExchange, resolveExchange];
    const { result } = await withReplay({ exchanges }, () => waitForAReply(storePath));
    const runId = result.started.runId;
    try {
      await deliverReply(storePath, runId, CUSTOMER_REPLY);
    } catch (error) {
      console.log(`second delivery: ${(error as Error).message.replace(runId, "<run id>")}`);
    }
    const records = await new FileWorkflowRunStore(storePath).list();
    const sources = records.flatMap((record) => workflowRunContinuations(record).map((c) => c.source));
    console.log(`store: ${records.length} run, continued by ${sources.join(", ")}`);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();

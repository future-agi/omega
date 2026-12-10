// OmegaTraceLearningOptions: what is recorded on each captured item (`source`, `tags`, `ownerId`,
// `releaseId`, `metadata`, `workflowId`), and whose items they are (`agentId`).
import { supportApp } from "./support-app.ts";

export async function main() {
  const { app, traceIds } = await supportApp();
  const labelled = await app.learnFromTrace(traceIds[0]!, {
    source: "nightly-review",
    tags: ["billing-outage"],
    ownerId: "support-lead",
    releaseId: "2026-09-25",
    workflowId: "order-triage",
    metadata: { ticket: "desk-118" }
  });
  const item = labelled.items.find((candidate) => candidate.metadata?.toolName === "search_kb")!;
  const meta = item.metadata ?? {};
  const billing = await app.learnFromTrace(traceIds[0]!, { agentId: "billing-bot" }); // (1)
  const lines = [
    `source ${meta.source}, owner ${meta.ownerId}, release ${meta.releaseId}, ` +
      `ticket ${meta.ticket}`,
    `workflow ${meta.workflowId}, last tags ${item.tags.slice(-2).join(" ")}`,
    `recorded for ${item.agentId}; for billing-bot: ${billing.items.length} items`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();

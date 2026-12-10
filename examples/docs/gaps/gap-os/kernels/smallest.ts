// The smallest process-kernel example: one agent process in the process table, charged, killed on
// its budget, and refused an illegal move afterwards.
import { AgentProcessError, createAgentProcessKernel } from "@omega/core";

export async function main() {
  const kernel = createAgentProcessKernel({ defaultPolicy: { killOnBudgetExceeded: true } }); // (1)
  kernel.spawn({ id: "triage", identity: { role: "triage" }, budget: { maxTokens: 10_000 } });
  kernel.start("triage");
  kernel.heartbeat("triage");
  kernel.recordSpend("triage", { tokens: 6_000, costUsd: 0.01 });
  const ended = kernel.recordSpend("triage", { tokens: 6_000, costUsd: 0.01 }); // (2)
  console.log(`status: ${ended.status} (${ended.endReasonCategory}), tokens ${ended.spend.tokens}`);
  console.log(`events: ${kernel.getEvents("triage").map((event) => event.type).join(" -> ")}`);
  try {
    kernel.start("triage"); // (3)
  } catch (error) {
    if (!(error instanceof AgentProcessError)) throw error;
    console.log(`start again: ${error.code}`);
  }
  return kernel.getProcess("triage")!;
}

if (process.argv[1] === import.meta.filename) await main();

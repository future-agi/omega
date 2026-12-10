// RecordSpendInput and the lifecycle option bags: idempotent spend by source id, a late reconcile
// after the process ended, a kill with a category, stale and orphan marking without failing, and
// the retry ceiling.
import {
  AgentProcessError,
  createAgentProcessKernel,
  retryAgentProcessFrom
} from "@omega/core";

export async function main() {
  let clock = Date.parse("2026-09-27T09:00:00Z");
  const kernel = createAgentProcessKernel({ now: () => clock });
  kernel.spawn({ id: "job", identity: { role: "etl" }, budget: { maxCostUsd: 1 } });
  kernel.start("job");
  kernel.recordSpend("job", { sourceId: "call-1", costUsd: 0.2, tokens: 900 }); // (1)
  kernel.recordSpend("job", { sourceId: "call-1", costUsd: 0.2, tokens: 900 });
  let conflict = "";
  try {
    kernel.recordSpend("job", { sourceId: "call-1", costUsd: 0.3 });
  } catch (error) {
    conflict = (error as AgentProcessError).code;
  }
  kernel.pause("job", { reason: "waiting on the warehouse", metadata: { ticket: "OPS-7" } }); // (2)
  kernel.resume("job");
  const killed = kernel.kill("job", { reason: "policy: data residency", category: "policy" });
  const late = kernel.recordSpend("job", { sourceId: "invoice-2", costUsd: 5 }); // (3)
  let refused = "";
  try {
    kernel.recordSpend("job", { costUsd: 0.01 });
  } catch (error) {
    refused = (error as AgentProcessError).code;
  }
  const paused = kernel.getEvents("job").find((event) => event.type === "paused");

  kernel.spawn({ id: "sync", identity: { role: "sync" }, parentProcessId: "job" });
  kernel.start("sync");
  clock += 120_000;
  const flagged = kernel.markStale(60_000, { reason: "no heartbeat for a minute" }); // (4)
  const orphans = kernel.markOrphans({ category: "error" });
  const retries: string[] = [];
  let source = kernel.fail("sync", "worker crashed");
  try {
    for (;;) {
      const options = { maxRetries: 1, metadata: { cause: "crash" } };
      source = retryAgentProcessFrom(kernel, source.ref.id, options);
      retries.push(`attempt ${source.metadata?.retryCount}`);
      kernel.start(source.ref.id);
      source = kernel.fail(source.ref.id, "worker crashed again");
    }
  } catch (error) {
    retries.push((error as AgentProcessError).code); // (5)
  }
  return { conflict, killed, late, refused, paused, flagged, orphans, retries };
}

if (process.argv[1] === import.meta.filename) await main();

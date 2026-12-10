// Liveness in the process table: a worker that stops sending heartbeats is flagged stale and
// failed, the failed worker is retried as a new process that records its lineage, and when the
// parent is killed its remaining children are found and failed as orphans.
import {
  createAgentProcessKernel,
  findOrphanAgentProcesses,
  killAgentProcessTree,
  retryAgentProcessFrom
} from "@omega/core";

export async function main() {
  let clock = Date.parse("2026-09-27T09:00:00Z");
  const kernel = createAgentProcessKernel({ now: () => clock, staleAfterMs: 30_000 }); // (1)
  kernel.spawn({ id: "crawl", identity: { role: "coordinator" } });
  kernel.start("crawl");
  for (const id of ["fetch-a", "fetch-b"]) {
    kernel.spawn({ id, identity: { role: "fetcher" }, parentProcessId: "crawl" });
    kernel.start(id);
  }

  clock += 20_000;
  kernel.heartbeat("crawl");
  kernel.heartbeat("fetch-b");
  clock += 20_000; // (2)
  const stale = kernel.markStale(undefined, { fail: true });
  console.log(`stale: ${stale.map((p) => `${p.ref.id} ${p.status} (${p.endReasonCategory})`)}`);

  const retry = retryAgentProcessFrom(kernel, "fetch-a", { maxRetries: 2 }); // (3)
  kernel.start(retry.ref.id);
  const { retryOf, retryCount } = retry.metadata ?? {};
  console.log(`retry: a new process, attempt ${retryCount} of ${retryOf}`);
  const name = (id: string) => (id === retry.ref.id ? `${retryOf} retry` : id);

  kernel.kill("crawl", { reason: "operator cancelled the crawl" });
  const orphans = findOrphanAgentProcesses(kernel.listProcesses()); // (4)
  console.log(`orphans: ${orphans.map((p) => name(p.ref.id)).join(", ")}`);
  const failed = kernel.markOrphans({ failOrphans: true });
  const failedNames = failed.map((p) => `${name(p.ref.id)} (${p.endReasonCategory})`);
  console.log(`failed: ${failedNames.join(", ")}`);
  const again = killAgentProcessTree(kernel, "crawl"); // (5)
  const steps = again.map((step) => `${name(step.id)} ${step.outcome}`);
  console.log(`kill tree again: ${steps.join(", ")}`);
  return { stale, retry, orphans, failed, again };
}

if (process.argv[1] === import.meta.filename) await main();

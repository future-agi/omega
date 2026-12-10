// A durable run that ran twice was put back in the queue by stale recovery while its first worker
// was still running it. Recover only runs that have been running longer than any run can take.
import { DurableRunWorker, type DurableRunController } from "@omega/core";

export function worker(controller: DurableRunController, workerId: string) {
  return new DurableRunWorker({
    controller,
    workerId,
    recoverStaleAfterMs: 30 * 60_000 // (1)
  });
}

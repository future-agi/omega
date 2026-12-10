// Fix for "illegal assignment transition assigned -> completed": complete() moves in_progress to
// completed only. Start the assignment through the scheduler behind the handle first.
import type { HarnessHandle } from "@omega/core";

export function main(harness: HarnessHandle) {
  const crew = harness.defineSociety({
    name: "release-crew",
    members: [{ name: "researcher", duty: "gather evidence for each fix" }]
  });
  const scheduler = harness.os.society("release-crew"); // (1)
  const work = crew.assign({ description: "Fix the login timeout" });
  scheduler.startAssignment(work.workItemId); // (2)
  crew.complete(work.workItemId, { evidenceRefs: ["ci:run/5120"] });
  const ledger = harness.os.societyLedger("release-crew");
  return ledger.map((event) => event.scheduleAction ?? event.kind);
}

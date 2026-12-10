// The society scheduler: three members join a roster, take work, and talk; one member leaves with
// work still open, so its work moves to another member with a handoff receipt instead of being
// lost; a missed due date becomes a recorded breach. Every step is one event on an append-only
// ledger.
import { createSocietyScheduler } from "@omega/core";

export async function main() {
  let clock = Date.parse("2026-09-27T09:00:00Z");
  const scheduler = createSocietyScheduler({
    societyId: "launch-review",
    nowIso: () => new Date(clock).toISOString() // (1)
  });
  for (const [id, role] of [["ana", "researcher"], ["bo", "writer"], ["cy", "reviewer"]] as const) {
    scheduler.spawn({ process: { id, kind: "agent" }, role, capacity: 2 }); // (2)
    scheduler.admit(id);
  }
  const work = (id: string, description: string) => ({ id, description });
  scheduler.assign(work("compare-prices", "Compare three vendors"), { memberId: "ana" });
  scheduler.assign(work("draft-post", "Draft the launch post"), { memberId: "bo" });
  scheduler.assign(work("check-links", "Check every link in the post"), {
    memberId: "cy",
    dueBy: "2026-09-27T12:00:00Z" // (3)
  });
  scheduler.startAssignment("compare-prices");
  scheduler.recordMessage({
    sender: { id: "ana" },
    recipients: [{ id: "bo" }],
    summary: "Vendor B is 20% cheaper; use it in the post." // (4)
  });
  scheduler.completeAssignment("compare-prices", { evidenceRefs: ["artifact:prices.csv"] });

  const removal = scheduler.remove("bo"); // (5)
  const handoff = removal.reassigned?.[0];
  console.log(`bo leaves: ${removal.disposition}, draft-post -> ${handoff?.to.id}`);

  clock = Date.parse("2026-09-27T13:00:00Z");
  const breaches = scheduler.detectBreaches(); // (6)
  const breached = breaches.map((c) => `${c.receipt.workItem} @${c.receipt.committer.id}`);
  console.log(`breached at 13:00: ${breached.join(", ")}`);
  const states = scheduler.listCommitments().map(
    ({ receipt, status }) => `${receipt.workItem} @${receipt.committer.id} ${status}`
  );
  console.log(`commitments: ${states.join(", ")}`);
  const ledger = scheduler.getLedger();
  const kinds = ledger.map((event) => event.scheduleAction ?? event.kind);
  console.log(`ledger: ${ledger.length} events: ${kinds.join(", ")}`);
  return { removal, breaches, ledger, snapshot: scheduler.snapshot() };
}

if (process.argv[1] === import.meta.filename) await main();
